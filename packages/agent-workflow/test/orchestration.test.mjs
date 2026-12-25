import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	acquire,
	assertLease,
	atomicWrite,
	changeTicket,
	checkCycles,
	disposition,
	newBatch,
	reconcile,
	renew,
} from "../src/orchestration.mjs";
import { requireNoReportedFailures } from "../src/orchestration-checks.mjs";
import { execute } from "../src/orchestration-cli.mjs";
import {
	createGh,
	fallbackDependencies,
	GH_RETRY_BACKOFF_MS,
	ghRead,
	ghWrite,
	github,
	isTransientGhFailure,
	parentReference,
	recommendation,
	requireReady,
	resolveRuntime,
} from "../src/orchestration-github.mjs";
import { claimedTickets } from "../src/ticket-selection.mjs";
import { approved } from "./approval-fixtures.mjs";

const manifest = () => ({
	repository: "example/project",
	batchId: "pilot",
	cwd: "/tmp/project",
	baseBranch: "main",
	codexModel: "test-codex",
	tickets: [7, 8, 9],
});
const runtime = { provider: "claude/test", thinkingOptionId: "medium" };
const models = [
	{
		id: "claude-sonnet-5",
		label: "Sonnet 5",
		thinkingOptions: [{ id: "medium" }, { id: "high" }],
	},
];
const issue = (n, deps = []) => ({
	number: String(n),
	state: "OPEN",
	labels: ["ready-for-agent"],
	dependencies: deps.map(String),
	recommendation: { model: "Sonnet", effort: "medium" },
});
const approval = () => approved();
const snapshot = () => ({
	7: issue(7, [2]),
	8: issue(8, [7]),
	9: issue(9, [2]),
	2: { ...issue(2), state: "CLOSED" },
});
function worker(s, n) {
	changeTicket(s, n, "reserve", runtime);
	changeTicket(s, n, "attach", { workspaceId: `w${n}`, agentId: `a${n}` });
}
function pull() {
	return {
		number: 17,
		state: "OPEN",
		mergedAt: null,
		baseRefName: "main",
		headRefName: "tickets/pilot/7",
		headRefOid: "abc",
		headRepository: { name: "project" },
		headRepositoryOwner: { login: "example" },
		statusCheckRollup: [],
		mergeable: "MERGEABLE",
		mergeStateStatus: "CLEAN",
	};
}
function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "orchestration-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "state.json");
	execute("init", path, manifest());
	const { token } = execute("acquire", path);
	return { path, token };
}
test("validates batch identity, ticket uniqueness and concurrency", () => {
	for (const change of [
		{ repository: "bad" },
		{ batchId: "../bad" },
		{ tickets: [7, "#7"] },
		{ tickets: [";rm"] },
		{ concurrency: 4 },
		{ tickets: [] },
	])
		assert.throws(() => newBatch({ ...manifest(), ...change }));
	assert.equal(newBatch(manifest()).concurrency, 3);
	assert.equal(newBatch(manifest()).cron, "*/30 8-19 * * *");
});
test("renewable lease fences previous owner after expiry", () => {
	const s = newBatch(manifest()),
		first = acquire(s, 0);
	assert.equal(acquire(s, 1).acquired, false);
	renew(s, first.token, 100);
	assert.equal(acquire(s, 600050).acquired, false);
	const second = acquire(s, 600101);
	assert.equal(second.acquired, true);
	assert.throws(() => assertLease(s, first.token, 600102));
	assertLease(s, second.token, 600102);
});
test("expired lease can be released only by its saved owner", (t) => {
	const f = fixture(t);
	const old = JSON.parse(readFileSync(f.path, "utf8"));
	old.lease.expiresAt = Date.now() - 1;
	atomicWrite(f.path, old);
	assert.deepEqual(execute("release", f.path, { token: f.token }), {
		released: true,
	});
	assert.equal(JSON.parse(readFileSync(f.path, "utf8")).lease, null);
	const next = execute("acquire", f.path);
	assert.throws(
		() => execute("release", f.path, { token: f.token }),
		/owned by another run/,
	);
	assert.equal(
		JSON.parse(readFileSync(f.path, "utf8")).lease.token,
		next.token,
	);
});
test("dependency order and external blockers do not expand selection", () => {
	const s = newBatch(manifest()),
		issues = snapshot();
	assert.deepEqual(reconcile(s, issues).launchable, ["7", "9"]);
	s.tickets[7].status = "awaiting_merge";
	assert.equal(reconcile(s, issues).launchable.includes("8"), false);
	s.tickets[7].status = "completed";
	assert.equal(reconcile(s, issues).launchable.includes("8"), true);
	assert.throws(
		() => checkCycles({ 7: issue(7, [8]), 8: issue(8, [7]) }),
		/cycle/,
	);
	const waiting = newBatch(manifest());
	issues[2].state = "OPEN";
	assert.deepEqual(reconcile(waiting, issues).launchable, []);
	assert.equal(Object.keys(waiting.tickets).length, 3);
});
test("parent specs in a batch are blocked for readiness and cannot be reserved", () => {
	const s = newBatch(manifest()),
		issues = snapshot();
	issues[7].subTickets = ["11", "12"];
	assert.deepEqual(reconcile(s, issues).launchable, ["9"]);
	assert.equal(s.tickets[7].status, "blocked");
	assert.equal(s.tickets[7].blockKind, "readiness");
	assert.match(s.tickets[7].reason, /Parent spec.*#11, #12/);
	assert.throws(
		() => requireReady(s, s.tickets[7], issues),
		/parent spec.*#11, #12/,
	);
	issues[7].subTickets = [];
	reconcile(s, issues);
	assert.equal(s.tickets[7].status, "queued");
});
test("parent references accept sections, lines and local URLs only", () => {
	assert.equal(
		parentReference("## Parent\n\n#152 (Phase 20 - foundation)\n"),
		"152",
	);
	assert.equal(parentReference("**Parent:** #7"), "7");
	assert.equal(
		parentReference(
			"## Parent\nhttps://github.com/Example/Project/issues/9\n## Next",
			"example/project",
		),
		"9",
	);
	assert.equal(
		parentReference(
			"## Parent\nhttps://github.com/other/repo/issues/9",
			"example/project",
		),
		null,
	);
	assert.equal(parentReference("## Parent\n\nNone\n## Blocked by\n\n#3"), null);
	assert.equal(parentReference("Relates to #5"), null);
	assert.equal(parentReference("## Parent\n\nother/repo#4"), null);
});
test("reservations prevent duplicates and cap execution while awaiting merge frees slots", () => {
	const s = newBatch({ ...manifest(), tickets: [7, 8, 9, 10] });
	for (const n of [7, 8, 9]) worker(s, n);
	assert.throws(() => worker(s, 10), /slot/);
	assert.throws(() => worker(s, 7), /invalid/);
	changeTicket(s, 7, "review", { evidence: "tests and diff" });
	s.tickets[7].pr = 17;
	changeTicket(s, 7, "ready", {
		evidence: "review complete",
		reviewedHead: "abc",
	});
	worker(s, 10);
});
test("two fixes then human block; permission waits keep their execution slot", () => {
	const s = newBatch(manifest());
	worker(s, 7);
	for (let i = 0; i < 2; i++) {
		changeTicket(s, 7, "review", { evidence: "result" });
		assert.equal(
			changeTicket(s, 7, "fix", { reason: "test failure" }).status,
			"implementing",
		);
	}
	changeTicket(s, 7, "review", { evidence: "result" });
	assert.equal(
		changeTicket(s, 7, "fix", { reason: "still wrong" }).status,
		"blocked",
	);
	assert.throws(
		() => changeTicket(s, 7, "resume", { evidence: "retry" }),
		/resetFixCycles/,
	);
	worker(s, 9);
	changeTicket(s, 9, "block", { reason: "permission" });
	assert.equal(s.tickets[9].workerActive, true);
});
test("an interrupted second repair resumes without resetting its repair history", () => {
	const s = newBatch(manifest());
	worker(s, 7);
	for (let i = 0; i < 2; i++) {
		changeTicket(s, 7, "review", { evidence: "result" });
		changeTicket(s, 7, "fix", { reason: "test failure" });
	}
	changeTicket(s, 7, "block", {
		reason: "provider session limit",
		workerStopped: true,
	});

	const resumed = changeTicket(s, 7, "resume", {
		evidence: "saved worker finished the authorised repair",
	});
	assert.equal(resumed.status, "implementing");
	assert.equal(resumed.fixCycles, 2);
	changeTicket(s, 7, "review", { evidence: "result" });
	assert.equal(
		changeTicket(s, 7, "fix", { reason: "still wrong" }).status,
		"blocked",
	);
});
test("a repair-limit block requires an explicit reset and resumes into review", () => {
	const s = newBatch(manifest());
	worker(s, 7);
	for (let i = 0; i < 2; i++) {
		changeTicket(s, 7, "review", { evidence: "result" });
		changeTicket(s, 7, "fix", { reason: "test failure" });
	}
	changeTicket(s, 7, "block", {
		reason: "provider session limit",
		workerStopped: true,
	});
	changeTicket(s, 7, "resume", { evidence: "worker recovered" });
	changeTicket(s, 7, "review", { evidence: "result" });
	changeTicket(s, 7, "fix", { reason: "still wrong" });

	assert.throws(
		() => changeTicket(s, 7, "resume", { evidence: "another attempt" }),
		/resetFixCycles/,
	);
	const resumed = changeTicket(s, 7, "resume", {
		evidence: "human authorised another repair budget",
		resetFixCycles: true,
	});
	assert.equal(resumed.status, "reviewing");
	assert.equal(resumed.fixCycles, 0);
});
test("a reconciled live worker on a blocked ticket consumes repository capacity", () => {
	const s = newBatch({ ...manifest(), tickets: [7, 8], concurrency: 1 });
	worker(s, 7);
	changeTicket(s, 7, "block", {
		reason: "worker was believed stopped",
		workerStopped: true,
	});
	assert.deepEqual(disposition(s).launchable, ["8"]);

	const reconciled = changeTicket(s, 7, "attach", { workerActive: true });
	assert.equal(reconciled.status, "blocked");
	assert.equal(reconciled.workerActive, true);
	assert.equal(disposition(s).slots, 0);
	assert.deepEqual(disposition(s).launchable, []);
});
test("uncertain launches require reconciliation before resume", () => {
	const s = newBatch(manifest());
	changeTicket(s, 7, "reserve", runtime);
	changeTicket(s, 7, "block", { reason: "interrupted" });
	assert.throws(
		() => changeTicket(s, 7, "resume", { evidence: "short agent list empty" }),
		/uncertain/,
	);
	changeTicket(s, 7, "attach", { workspaceId: "w", agentId: "a" });
	changeTicket(s, 7, "resume", { evidence: "matched launchKey" });
	assert.equal(s.tickets[7].status, "implementing");
	assert.throws(
		() => changeTicket(s, 7, "attach", { agentId: "other" }),
		/already/,
	);
});
test("attach replaces a saved agent only with replaceAgentId, evidence and workerActive", () => {
	const s = newBatch({ ...manifest(), tickets: [7, 8], concurrency: 1 });
	worker(s, 7);
	changeTicket(s, 7, "block", {
		reason: "saved agent stopped on a permission refusal",
		workerStopped: true,
	});
	const replace = { agentId: "b7", evidence: "saved session unusable" };
	assert.throws(
		() => changeTicket(s, 7, "attach", { ...replace, workerActive: true }),
		/agent already attached/,
	);
	assert.throws(
		() =>
			changeTicket(s, 7, "attach", {
				agentId: "b7",
				replaceAgentId: true,
				workerActive: true,
			}),
		/evidence required/,
	);
	assert.throws(
		() => changeTicket(s, 7, "attach", { ...replace, replaceAgentId: true }),
		/workerActive/,
	);
	assert.throws(
		() =>
			changeTicket(s, 7, "attach", {
				...replace,
				replaceAgentId: true,
				workerActive: true,
				workspaceId: "elsewhere",
			}),
		/workspace already attached/,
	);
	assert.throws(
		() =>
			changeTicket(s, 7, "attach", {
				...replace,
				agentId: "a7",
				replaceAgentId: true,
				workerActive: true,
			}),
		/already bound/,
	);
	assert.equal(s.tickets[7].agentId, "a7");
	assert.equal(s.tickets[7].workerActive, false);

	const replaced = changeTicket(
		s,
		7,
		"attach",
		{ ...replace, replaceAgentId: true, workerActive: true, workspaceId: "w7" },
		5_000,
	);
	assert.equal(replaced.status, "blocked");
	assert.equal(replaced.agentId, "b7");
	assert.equal(replaced.workspaceId, "w7");
	assert.equal(replaced.workerActive, true);
	assert.deepEqual(replaced.replacedAgents, [
		{
			previousAgentId: "a7",
			agentId: "b7",
			at: new Date(5_000).toISOString(),
			evidence: "saved session unusable",
		},
	]);
	assert.equal(disposition(s).slots, 0);
	changeTicket(s, 7, "resume", { evidence: "continuation running" });
	assert.equal(s.tickets[7].status, "implementing");
	assert.throws(
		() => changeTicket(s, 7, "attach", { agentId: "a7" }),
		/agent already attached/,
	);
});
test("resume with agentId replaces the saved agent in the same call", () => {
	const s = newBatch({ ...manifest(), tickets: [7, 8], concurrency: 1 });
	worker(s, 7);
	changeTicket(s, 7, "block", {
		reason: "saved agent's provider login was revoked",
		workerStopped: true,
	});
	assert.throws(
		() =>
			changeTicket(s, 7, "resume", {
				agentId: "b7",
				workspaceId: "elsewhere",
				evidence: "fresh agent launched",
			}),
		/workspace already attached/,
	);
	assert.throws(
		() =>
			changeTicket(s, 7, "resume", {
				agentId: "a7",
				evidence: "fresh agent launched",
			}),
		/already bound/,
	);
	assert.equal(s.tickets[7].status, "blocked");
	assert.equal(s.tickets[7].agentId, "a7");
	// The replacement is already running, so it needs no free slot to resume.
	worker(s, 8);
	assert.equal(disposition(s).slots, 0);
	const resumed = changeTicket(
		s,
		7,
		"resume",
		{ agentId: "b7", evidence: "fresh agent launched in w7" },
		9_000,
	);
	assert.equal(resumed.status, "implementing");
	assert.equal(resumed.agentId, "b7");
	assert.equal(resumed.workerActive, true);
	assert.deepEqual(resumed.replacedAgents, [
		{
			previousAgentId: "a7",
			agentId: "b7",
			at: new Date(9_000).toISOString(),
			evidence: "fresh agent launched in w7",
		},
	]);
});
test("resume with agentId never skips the replacement evidence", () => {
	const s = newBatch(manifest());
	worker(s, 9);
	changeTicket(s, 9, "block", {
		reason: "limit",
		blockKind: "provider-limit",
		resetAt: "2000-01-01T00:00:00Z",
		workerStopped: true,
	});
	assert.throws(
		() => changeTicket(s, 9, "resume", { agentId: "b9" }),
		/evidence required/,
	);
	assert.equal(s.tickets[9].status, "blocked");
	assert.equal(s.tickets[9].agentId, "a9");
});
test("sync reports the replacement agent, not the one it replaced", (t) => {
	const { path, token } = fixture(t);
	const pr = pull();
	const options = {
		github: () => ({ approval, snapshot, pr: () => pr }),
	};
	execute("reserve", path, { token, number: 7, models }, options);
	execute(
		"attach",
		path,
		{ token, number: 7, workspaceId: "w", agentId: "a" },
		options,
	);
	execute("link-pr", path, { token, number: 7, pr: 17 }, options);
	execute(
		"block",
		path,
		{ token, number: 7, reason: "daemon refused agent send" },
		options,
	);
	execute(
		"resume",
		path,
		{ token, number: 7, agentId: "b", evidence: "continuation agent in w" },
		options,
	);
	pr.mergeStateStatus = "BEHIND";
	const synced = execute("sync", path, { token }, options);
	assert.equal(synced.baseUpdates.length, 1);
	assert.equal(synced.baseUpdates[0].agentId, "b");
	const saved = execute("status", path).tickets[7];
	assert.equal(saved.status, "implementing");
	assert.equal(saved.agentId, "b");
	assert.equal(saved.workerActive, true);
	assert.deepEqual(
		saved.replacedAgents.map(({ previousAgentId, agentId }) => ({
			previousAgentId,
			agentId,
		})),
		[{ previousAgentId: "a", agentId: "b" }],
	);
});
test("schedule pauses for human blocked chains, waits for merges, stops when complete", () => {
	const s = newBatch(manifest());
	reconcile(s, snapshot());
	for (const n of [7, 9])
		changeTicket(s, n, "block", { reason: "clarify", workerStopped: true });
	s.tickets[8].dependencies = ["7"];
	assert.equal(disposition(s).pauseSchedule, true);
	s.tickets[7].status = "awaiting_merge";
	assert.equal(disposition(s).pauseSchedule, false);
	for (const t of Object.values(s.tickets)) t.status = "completed";
	assert.equal(disposition(s).pauseSchedule, true);
});
test("provider-limit blocks carry resetAt and resume without evidence only after reset", () => {
	const s = newBatch(manifest());
	reconcile(s, snapshot());
	worker(s, 9);
	const now = Date.parse("2026-09-25T10:00:00Z");
	assert.throws(
		() =>
			changeTicket(s, 9, "block", {
				reason: "limit",
				blockKind: "provider-limit",
			}),
		/resetAt required/,
	);
	assert.throws(
		() => changeTicket(s, 9, "block", { reason: "x", blockKind: "other" }),
		/blockKind/,
	);
	changeTicket(
		s,
		9,
		"block",
		{
			reason: "Claude weekly limit",
			blockKind: "provider-limit",
			resetAt: "2026-09-25T13:00:00Z",
			workerStopped: true,
		},
		now,
	);
	assert.equal(s.tickets[9].blockKind, "provider-limit");
	assert.equal(s.tickets[9].resetAt, "2026-09-25T13:00:00.000Z");
	// Waiting for a reset keeps the schedule running.
	assert.equal(disposition(s, now).pauseSchedule, false);
	assert.deepEqual(disposition(s, now).resumable, []);
	assert.throws(() => changeTicket(s, 9, "resume", {}, now), /resets at/);
	const later = Date.parse("2026-09-25T13:00:00Z");
	assert.deepEqual(disposition(s, later).resumable, ["9"]);
	changeTicket(s, 9, "resume", {}, later);
	assert.equal(s.tickets[9].status, "implementing");
	assert.equal(s.tickets[9].blockKind, null);
	assert.equal(s.tickets[9].resetAt, undefined);
	// Human blocks stay manual and cannot be downgraded to automatic recovery.
	changeTicket(s, 9, "block", { reason: "permission", workerStopped: true });
	assert.deepEqual(disposition(s, later).resumable, []);
	assert.throws(() => changeTicket(s, 9, "resume", {}, later), /evidence/);
	assert.throws(
		() =>
			changeTicket(s, 9, "block", {
				reason: "limit",
				blockKind: "provider-limit",
				resetAt: "2026-09-25T13:00:00Z",
			}),
		/human block/,
	);
	// A later human block replaces a provider-limit block.
	changeTicket(s, 9, "resume", { evidence: "permission granted" });
	changeTicket(s, 9, "block", {
		reason: "limit",
		blockKind: "provider-limit",
		resetAt: "2026-09-25T13:00:00Z",
	});
	changeTicket(s, 9, "block", { reason: "clarify" });
	assert.equal(s.tickets[9].blockKind, "human");
	assert.equal(s.tickets[9].resetAt, undefined);
	assert.throws(() => changeTicket(s, 9, "resume", {}, later), /evidence/);
});
test("CLI withholds provider-limit resume while the shared Claude cooldown is active", (t) => {
	const { path, token } = fixture(t);
	const cooldown = join(path, "..", "cooldown.json");
	const options = {
		fallbackStatePath: cooldown,
		github: () => ({ approval, snapshot, pr: pull }),
	};
	execute("sync", path, { token }, options);
	execute("reserve", path, { token, number: 9, models }, options);
	execute(
		"attach",
		path,
		{ token, number: 9, workspaceId: "w9", agentId: "a9" },
		options,
	);
	execute(
		"block",
		path,
		{
			token,
			number: 9,
			reason: "Claude weekly limit",
			blockKind: "provider-limit",
			resetAt: "2000-01-01T00:00:00Z",
			workerStopped: true,
		},
		options,
	);
	execute(
		"record-claude-limit",
		path,
		{
			error: "You've hit your weekly limit; resets at 2099-01-01T00:00:00Z",
			failureKey: "a9:turn-2",
		},
		options,
	);
	assert.deepEqual(execute("sync", path, { token }, options).resumable, []);
	assert.throws(
		() => execute("resume", path, { token, number: 9 }, options),
		/cooldown still active/,
	);
	rmSync(cooldown);
	assert.deepEqual(execute("sync", path, { token }, options).resumable, ["9"]);
	assert.equal(
		execute("resume", path, { token, number: 9 }, options).status,
		"implementing",
	);
});
test("closed ready issue cannot launch", () => {
	const s = newBatch(manifest()),
		issues = snapshot();
	issues[7].state = "CLOSED";
	assert.equal(reconcile(s, issues).launchable.includes("7"), false);
	assert.equal(s.tickets[7].blockKind, "human");
});
test("body dependencies and recommendations parse real ticket formats", () => {
	assert.deepEqual(fallbackDependencies("Blocked by: #2, #3"), ["2", "3"]);
	assert.deepEqual(fallbackDependencies("## Blocked by\n\n#7 (CSV export)\n"), [
		"7",
	]);
	assert.deepEqual(
		fallbackDependencies("## Blocked by\n\n#7\n\n## Notes\n#99"),
		["7"],
	);
	assert.deepEqual(recommendation("- **Claude:** `Sonnet / medium`"), {
		model: "Sonnet",
		effort: "medium",
	});
	assert.throws(() => fallbackDependencies("Blocked by: something"), /parse/);
});
test("model resolver respects exact names and advertised effort", () => {
	assert.deepEqual(
		resolveRuntime({ model: "Sonnet", effort: "medium" }, models),
		{ provider: "claude/claude-sonnet-5", thinkingOptionId: "medium" },
	);
	assert.throws(
		() => resolveRuntime({ model: "Sonnet", effort: "max" }, models),
		/unsupported/,
	);
	assert.throws(
		() =>
			resolveRuntime({ model: "claude-sonnet-4-6", effort: "medium" }, models),
		/unsupported/,
	);
});
test("dependency errors fail closed except unsupported endpoint; empty native edges fall back", () => {
	const data = {
		number: 7,
		body: "## Blocked by\n\n#2",
		labels: [],
		state: "OPEN",
	};
	assert.deepEqual(
		github("example/project", (a) =>
			a[0] === "api" ? "[[]]" : JSON.stringify(data),
		).issue(7).dependencies,
		["2"],
	);
	for (const code of [403, 404]) {
		const api = github("example/project", (a) => {
			if (a[0] === "api") throw new Error(`HTTP ${code}`);
			return JSON.stringify(data);
		});
		if (code === 403) assert.throws(() => api.issue(7), /403/);
		else assert.deepEqual(api.issue(7).dependencies, ["2"]);
	}
});
test("plan-gated branch protection is reported as unavailable, not retryable", () => {
	const denied = (message) =>
		github("example/project", () => {
			throw Object.assign(new Error("Command failed: gh api"), {
				stderr: message,
			});
		});
	assert.throws(
		() =>
			denied(
				"gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)",
			).requiredStatusChecks("main"),
		(error) => error.code === "BRANCH_PROTECTION_UNAVAILABLE",
	);
	assert.throws(
		() => denied("gh: Bad credentials (HTTP 401)").requiredStatusChecks("main"),
		(error) => !error.code && /Command failed/.test(error.message),
	);
});
test("completion requires matching merged PR and retries partial label/closure writes", () => {
	const s = newBatch(manifest());
	worker(s, 7);
	const t = s.tickets[7];
	t.pr = 17;
	const pr = pull(),
		item = { body: "", labels: [{ name: "ready-for-agent" }], state: "OPEN" };
	let closes = 0,
		fail = true;
	const api = github("example/project", (a) => {
		if (a[0] === "pr") return JSON.stringify(pr);
		if (a[0] === "label") return "";
		if (a[1] === "view") return JSON.stringify(item);
		if (a[1] === "edit") {
			item.labels = [{ name: "done" }];
			return "";
		}
		if (a[1] === "close") {
			if (fail) {
				fail = false;
				throw new Error("network interrupted");
			}
			item.state = "CLOSED";
			closes++;
			return "";
		}
		throw new Error("unexpected call");
	});
	assert.throws(() => api.finalize(s, t), /not merged/);
	assert.equal(item.state, "OPEN");
	pr.state = "MERGED";
	pr.mergedAt = "2026-09-20";
	assert.throws(() => api.finalize(s, t), /interrupted/);
	assert.notEqual(t.status, "completed");
	api.finalize(s, t);
	api.finalize(s, t);
	assert.equal(closes, 1);
	assert.equal(t.status, "completed");
	assert.deepEqual(item.labels, [{ name: "done" }]);
	pr.headRefName = "wrong";
	assert.throws(() => api.finalize(s, t), /does not match/);
});
test("CLI persists reservations across restarts and rejects competing lease owners", (t) => {
	const { path, token } = fixture(t),
		options = { github: () => ({ approval, snapshot, pr: pull }) };
	assert.equal(execute("acquire", path).acquired, false);
	execute("sync", path, { token }, options);
	execute("reserve", path, { token, number: 7, models }, options);
	assert.equal(execute("status", path).tickets[7].launchUncertain, true);
	assert.throws(
		() => execute("reserve", path, { token, number: 7, models }, options),
		/invalid/,
	);
	assert.throws(
		() =>
			execute(
				"attach",
				path,
				{ token: "wrong", number: 7, workspaceId: "x" },
				options,
			),
		/lease/,
	);
	execute("release", path, { token }, options);
	assert.equal(execute("acquire", path).acquired, true);
});
test("CLI does not complete open PR; rejects failing checks and invalidates changed heads", (t) => {
	const { path, token } = fixture(t),
		pr = pull(),
		options = {
			github: () => ({
				approval,
				snapshot,
				pr: () => pr,
				finalize: () => {
					throw new Error("must not finalize");
				},
			}),
		};
	execute("reserve", path, { token, number: 7, models }, options);
	execute(
		"attach",
		path,
		{ token, number: 7, workspaceId: "w", agentId: "a" },
		options,
	);
	execute("link-pr", path, { token, number: 7, pr: 17 }, options);
	execute("review", path, { token, number: 7, evidence: "tests" }, options);
	pr.statusCheckRollup = [
		{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" },
	];
	assert.throws(
		() =>
			execute(
				"ready",
				path,
				{ token, number: 7, evidence: "diff", reviewedHead: "abc" },
				options,
			),
		/reported check failures: ci/,
	);
	// A check that is merely still running (not yet a reported failure) does
	// not block ready.
	pr.statusCheckRollup = [{ status: "IN_PROGRESS" }];
	execute(
		"ready",
		path,
		{ token, number: 7, evidence: "diff", reviewedHead: "abc" },
		options,
	);
	execute("sync", path, { token }, options);
	assert.equal(execute("status", path).tickets[7].status, "awaiting_merge");
	pr.headRefOid = "new";
	execute("sync", path, { token }, options);
	assert.equal(execute("status", path).tickets[7].status, "blocked");
	pr.state = "CLOSED";
	execute("sync", path, { token }, options);
	assert.match(execute("status", path).tickets[7].reason, /without merge/);
});
test("ready tolerates a required check that has not reported yet; controller merge still requires it", (t) => {
	const { path, token } = fixture(t);
	const pr = pull();
	const options = {
		github: () => ({
			approval,
			snapshot,
			pr: () => pr,
			requiredStatusChecks: () => {
				throw new Error("HTTP 403");
			},
		}),
	};
	const policyDir = join(path, "..", ".intake");
	mkdirSync(policyDir);
	writeFileSync(
		join(policyDir, "policy.json"),
		JSON.stringify({
			version: 1,
			count: 2,
			repository: "example/project",
			requiredChecks: ["ci", "smoke"],
		}),
	);
	execute("reserve", path, { token, number: 7, models }, options);
	execute(
		"attach",
		path,
		{ token, number: 7, workspaceId: "w", agentId: "a" },
		options,
	);
	execute("link-pr", path, { token, number: 7, pr: 17 }, options);
	execute("review", path, { token, number: 7, evidence: "tests" }, options);
	const ready = () =>
		execute(
			"ready",
			path,
			{ token, number: 7, evidence: "diff", reviewedHead: "abc" },
			options,
		);
	const pass = (name) => ({ name, status: "COMPLETED", conclusion: "SUCCESS" });
	// A required check that only runs once the PR leaves draft is still
	// missing here; ready must not deadlock on it.
	pr.statusCheckRollup = [
		pass("ci"),
		{ name: "smoke", status: "COMPLETED", conclusion: "FAILURE" },
	];
	assert.throws(ready, /reported check failures: smoke/);
	pr.statusCheckRollup = [
		pass("ci"),
		{ name: "extra", status: "COMPLETED", conclusion: "FAILURE" },
	];
	assert.throws(ready, /reported check failures: extra/);
	pr.statusCheckRollup = [pass("ci")];
	ready();
	assert.throws(
		() => execute("merge-ready", path, { token, number: 7 }, options),
		/missing required checks: smoke/,
	);
	pr.statusCheckRollup = [pass("ci"), { context: "smoke", state: "SUCCESS" }];
	assert.equal(
		execute("merge-ready", path, { token, number: 7 }, options).mergeReady,
		true,
	);
	pr.statusCheckRollup.push({
		name: "extra",
		status: "COMPLETED",
		conclusion: "FAILURE",
	});
	assert.throws(
		() => execute("merge-ready", path, { token, number: 7 }, options),
		/unsuccessful checks: extra/,
	);
	pr.statusCheckRollup = [pass("ci")];
	assert.throws(
		() => execute("merge-ready", path, { token, number: 7 }, options),
		/missing required checks: smoke/,
	);
});
test("repository local gate and requiredChecks apply at controller merge, not ready", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "local-gate-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "state.json");
	const evidence = join(dir, "evidence.txt");
	writeFileSync(
		join(dir, "gate.mjs"),
		`import { existsSync, readFileSync } from "node:fs";\nconst expected = existsSync("evidence.txt") ? readFileSync("evidence.txt", "utf8").trim() : "";\nif (expected !== process.argv[3]) process.exit(1);\n`,
	);
	writeFileSync(
		join(dir, "toolkit-intake.json"),
		JSON.stringify({
			version: 1,
			repository: "example/project",
			baseBranch: "main",
			codexModel: "test-codex",
			count: 1,
			requiredChecks: ["ci", "local/full", "local/smoke", "local/visual"],
			localVerificationCommand: "gate.mjs",
		}),
	);
	execute("init", path, { ...manifest(), cwd: dir });
	const { token } = execute("acquire", path);
	const pr = pull();
	// The draft-only checks have not run yet, and no evidence file exists for
	// the local gate; ready must not deadlock on either.
	pr.statusCheckRollup = [
		{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" },
	];
	const options = { github: () => ({ approval, snapshot, pr: () => pr }) };
	execute("reserve", path, { token, number: 7, models }, options);
	execute(
		"attach",
		path,
		{ token, number: 7, workspaceId: "w", agentId: "a" },
		options,
	);
	execute("link-pr", path, { token, number: 7, pr: 17 }, options);
	execute("review", path, { token, number: 7, evidence: "review" }, options);
	execute(
		"ready",
		path,
		{ token, number: 7, evidence: "review", reviewedHead: "abc" },
		options,
	);
	const mergeReady = () =>
		execute("merge-ready", path, { token, number: 7 }, options);
	assert.throws(mergeReady, /missing required checks/);
	pr.statusCheckRollup = [
		"ci",
		"local/full",
		"local/smoke",
		"local/visual",
	].map((name) => ({ name, status: "COMPLETED", conclusion: "SUCCESS" }));
	assert.throws(mergeReady, /local verification gate refused/);
	writeFileSync(evidence, "wrong");
	assert.throws(mergeReady, /local verification gate refused/);
	writeFileSync(evidence, "abc");
	pr.statusCheckRollup[1].conclusion = "SKIPPED";
	assert.throws(mergeReady, /unsuccessful checks: local\/full/);
	pr.statusCheckRollup[1].conclusion = "SUCCESS";
	assert.equal(mergeReady().mergeReady, true);
	writeFileSync(evidence, "wrong");
	assert.throws(mergeReady, /local verification gate refused/);
	writeFileSync(evidence, "abc");
	assert.equal(mergeReady().mergeReady, true);
	pr.headRefOid = "def";
	assert.throws(mergeReady, /review must match current open PR head/);
});
test("merge-ready applies localVerificationTimeoutMs to the local gate", (t) => {
	const run = (timeoutMs) => {
		const dir = mkdtempSync(join(tmpdir(), "gate-timeout-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const path = join(dir, "state.json");
		writeFileSync(
			join(dir, "gate.mjs"),
			"await new Promise((done) => setTimeout(done, 1500));\n",
		);
		writeFileSync(
			join(dir, "toolkit-intake.json"),
			JSON.stringify({
				version: 1,
				repository: "example/project",
				baseBranch: "main",
				codexModel: "test-codex",
				count: 1,
				requiredChecks: ["ci"],
				localVerificationCommand: "gate.mjs",
				...(timeoutMs === undefined
					? {}
					: { localVerificationTimeoutMs: timeoutMs }),
			}),
		);
		execute("init", path, { ...manifest(), cwd: dir });
		const { token } = execute("acquire", path);
		const pr = pull();
		pr.statusCheckRollup = [
			{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" },
		];
		const options = { github: () => ({ approval, snapshot, pr: () => pr }) };
		execute("reserve", path, { token, number: 7, models }, options);
		execute(
			"attach",
			path,
			{ token, number: 7, workspaceId: "w", agentId: "a" },
			options,
		);
		execute("link-pr", path, { token, number: 7, pr: 17 }, options);
		execute("review", path, { token, number: 7, evidence: "review" }, options);
		execute(
			"ready",
			path,
			{ token, number: 7, evidence: "review", reviewedHead: "abc" },
			options,
		);
		return () => execute("merge-ready", path, { token, number: 7 }, options);
	};
	assert.throws(run(200), /local verification gate refused/);
	assert.equal(run(20_000)().mergeReady, true);
	// Absent field: the 30000 ms default leaves a 1.5 s gate to finish.
	assert.equal(run(undefined)().mergeReady, true);
});
test("controller merge fails closed without configured or readable required checks", (t) => {
	const { path, token } = fixture(t);
	const pr = pull();
	const options = {
		github: () => ({
			approval,
			snapshot,
			pr: () => pr,
			requiredStatusChecks: () => {
				throw new Error("HTTP 403");
			},
		}),
	};
	execute("reserve", path, { token, number: 7, models }, options);
	execute(
		"attach",
		path,
		{ token, number: 7, workspaceId: "w", agentId: "a" },
		options,
	);
	execute("link-pr", path, { token, number: 7, pr: 17 }, options);
	execute("review", path, { token, number: 7, evidence: "tests" }, options);
	execute(
		"ready",
		path,
		{ token, number: 7, evidence: "diff", reviewedHead: "abc" },
		options,
	);
	assert.throws(
		() => execute("merge-ready", path, { token, number: 7 }, options),
		/required checks not configured and branch protection is unavailable/,
	);
	options.github = () => ({
		approval,
		snapshot,
		pr: () => pr,
		requiredStatusChecks: () => {
			throw Object.assign(
				new Error("GitHub denied the branch protection API"),
				{
					code: "BRANCH_PROTECTION_UNAVAILABLE",
				},
			);
		},
	});
	assert.throws(
		() => execute("merge-ready", path, { token, number: 7 }, options),
		/required checks not configured: .*Set requiredChecks in toolkit-intake.json; retrying will not help/,
	);
	assert.equal(execute("status", path).tickets[7].status, "awaiting_merge");
	options.github = () => ({
		approval,
		snapshot,
		pr: () => pr,
		requiredStatusChecks: () => ["ci"],
	});
	assert.throws(
		() => execute("merge-ready", path, { token, number: 7 }, options),
		/missing required checks: ci/,
	);
	pr.statusCheckRollup = [
		{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" },
	];
	assert.equal(
		execute("merge-ready", path, { token, number: 7 }, options).mergeReady,
		true,
	);
});
test("abandoned filesystem mutex is never silently stolen", (t) => {
	const { path } = fixture(t);
	mkdirSync(`${path}.mutex`);
	assert.throws(() => execute("acquire", path), /state busy/);
});

test("changeTicket stamps updatedAt on every status transition", () => {
	const s = newBatch(manifest());
	changeTicket(s, 7, "reserve", runtime, 1000);
	assert.equal(s.tickets[7].updatedAt, new Date(1000).toISOString());
	changeTicket(s, 7, "attach", { workspaceId: "w", agentId: "a" }, 2000);
	assert.equal(s.tickets[7].updatedAt, new Date(1000).toISOString());
	changeTicket(s, 7, "review", { evidence: "tests" }, 3000);
	assert.equal(s.tickets[7].updatedAt, new Date(3000).toISOString());
	changeTicket(s, 7, "fix", { reason: "flaky" }, 4000);
	assert.equal(s.tickets[7].updatedAt, new Date(4000).toISOString());
	changeTicket(s, 7, "block", { reason: "permission" }, 5000);
	assert.equal(s.tickets[7].updatedAt, new Date(5000).toISOString());
	changeTicket(s, 7, "resume", { evidence: "resolved" }, 6000);
	assert.equal(s.tickets[7].updatedAt, new Date(6000).toISOString());
});
test("manifest priority order is preserved", () => {
	const s = newBatch({ ...manifest(), tickets: [9, 7, 8] });
	assert.deepEqual(disposition(s).launchable, ["9", "7", "8"]);
});
test("explicit recovery cannot exceed execution limit", () => {
	const s = newBatch({ ...manifest(), tickets: [7, 8, 9, 10] });
	worker(s, 7);
	changeTicket(s, 7, "block", { reason: "stopped", workerStopped: true });
	for (const n of [8, 9, 10]) worker(s, n);
	assert.throws(
		() => changeTicket(s, 7, "resume", { evidence: "permission resolved" }),
		/slot/,
	);
});
test("completion releases dependent ticket on same sync and schedule identity cannot change", (t) => {
	const { path, token } = fixture(t),
		issues = snapshot(),
		pr = pull();
	const options = {
		github: () => ({
			approval,
			snapshot: () => issues,
			pr: () => pr,
			finalize: (_s, ticket) => {
				ticket.status = "completed";
				ticket.workerActive = false;
			},
		}),
	};
	execute("reserve", path, { token, number: 7, models }, options);
	execute(
		"attach",
		path,
		{ token, number: 7, workspaceId: "w", agentId: "a" },
		options,
	);
	execute("link-pr", path, { token, number: 7, pr: 17 }, options);
	pr.state = "MERGED";
	pr.mergedAt = "2026-09-20";
	issues[7].state = "CLOSED";
	assert.ok(execute("sync", path, { token }, options).launchable.includes("8"));
	execute("schedule", path, { token, scheduleId: "s1" }, options);
	assert.throws(
		() => execute("schedule", path, { token, scheduleId: "s2" }, options),
		/already/,
	);
});
test("merge state gates ready and merge-ready; base updates keep fix cycles", (t) => {
	const { path, token } = fixture(t);
	const pr = pull();
	let fields;
	const api = github("example/project", (args) => {
		fields = args.at(-1);
		return JSON.stringify(pr);
	});
	api.pr(17);
	assert.match(fields, /mergeable,mergeStateStatus/);
	const options = {
		github: () => ({
			approval,
			snapshot,
			pr: () => pr,
			requiredStatusChecks: () => [],
		}),
	};
	execute("reserve", path, { token, number: 7, models }, options);
	execute(
		"attach",
		path,
		{ token, number: 7, workspaceId: "w", agentId: "a" },
		options,
	);
	execute("link-pr", path, { token, number: 7, pr: 17 }, options);
	execute("review", path, { token, number: 7, evidence: "tests" }, options);
	const ready = () =>
		execute(
			"ready",
			path,
			{ token, number: 7, evidence: "diff", reviewedHead: pr.headRefOid },
			options,
		);
	const mergeReady = () =>
		execute("merge-ready", path, { token, number: 7 }, options);
	pr.mergeable = "CONFLICTING";
	pr.mergeStateStatus = "DIRTY";
	assert.throws(ready, /conflicts with its base branch/);
	pr.mergeable = "UNKNOWN";
	pr.mergeStateStatus = "UNKNOWN";
	assert.throws(ready, /still being computed.*retry/);
	pr.mergeStateStatus = "CLEAN";
	delete pr.mergeable;
	assert.throws(ready, /merge state is unavailable/);
	pr.mergeable = "MERGEABLE";
	pr.mergeStateStatus = "UNSTABLE";
	ready();
	pr.mergeStateStatus = "BEHIND";
	assert.throws(mergeReady, /behind a base branch that requires up-to-date/);
	let synced = execute("sync", path, { token }, options);
	assert.deepEqual(synced.baseUpdates, [
		{
			number: "7",
			pr: 17,
			status: "awaiting_merge",
			agentId: "a",
			mergeState: "behind",
			reason: synced.baseUpdates[0].reason,
		},
	]);
	const state = JSON.parse(readFileSync(path, "utf8"));
	state.tickets[7].fixCycles = 2;
	atomicWrite(path, state);
	assert.throws(
		() => execute("update-base", path, { token, number: 7 }, options),
		/reason required/,
	);
	const updated = execute(
		"update-base",
		path,
		{ token, number: 7, reason: "update from main" },
		options,
	);
	assert.equal(updated.status, "implementing");
	assert.equal(updated.workerActive, true);
	assert.equal(updated.fixCycles, 2);
	assert.equal(updated.reviewedHead, null);
	pr.headRefOid = "rebased";
	pr.mergeStateStatus = "CLEAN";
	synced = execute("sync", path, { token }, options);
	assert.deepEqual(synced.baseUpdates, []);
	assert.equal(execute("status", path).tickets[7].status, "implementing");
	execute(
		"review",
		path,
		{ token, number: 7, evidence: "rebased; tests pass" },
		options,
	);
	ready();
	assert.equal(mergeReady().mergeReady, true);
	assert.equal(execute("status", path).tickets[7].fixCycles, 2);
});

test("requireNoReportedFailures ignores missing and pending checks, blocks only reported failures", () => {
	assert.throws(
		() => requireNoReportedFailures(null),
		/PR checks are unavailable/,
	);
	assert.doesNotThrow(() => requireNoReportedFailures([]));
	assert.doesNotThrow(() =>
		requireNoReportedFailures([
			{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" },
			{ name: "lint", status: "COMPLETED", conclusion: "NEUTRAL" },
			// A check gated to run only once a PR leaves draft reports "skipped"
			// while it is still a draft; that must not block ready.
			{ name: "e2e", status: "COMPLETED", conclusion: "SKIPPED" },
			// Still running, not yet a reported failure.
			{ name: "slow", status: "IN_PROGRESS" },
			{ name: "queued", status: "QUEUED" },
			// A commit-status check pending is likewise not a reported failure.
			{ context: "legacy", state: "PENDING" },
			{ context: "legacy-ok", state: "SUCCESS" },
		]),
	);
	assert.throws(
		() =>
			requireNoReportedFailures([
				{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" },
			]),
		/reported check failures: ci/,
	);
	assert.throws(
		() => requireNoReportedFailures([{ context: "legacy", state: "FAILURE" }]),
		/reported check failures: legacy/,
	);
});

test("ready succeeds on a draft PR with checks skipped for draft; merge-ready still refuses the draft", (t) => {
	const { path, token } = fixture(t);
	const pr = pull();
	pr.isDraft = true;
	// A check guarded by `if: !draft` reports "skipped" while the PR is a
	// draft; ready must not deadlock on it (issue: a required check that can
	// only run once a PR leaves draft should not block review completion).
	pr.statusCheckRollup = [
		{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" },
		{ name: "e2e", status: "COMPLETED", conclusion: "SKIPPED" },
	];
	const options = {
		github: () => ({
			approval,
			snapshot,
			pr: () => pr,
			requiredStatusChecks: () => [],
		}),
	};
	execute("reserve", path, { token, number: 7, models }, options);
	execute(
		"attach",
		path,
		{ token, number: 7, workspaceId: "w", agentId: "a" },
		options,
	);
	execute("link-pr", path, { token, number: 7, pr: 17 }, options);
	execute("review", path, { token, number: 7, evidence: "tests" }, options);
	execute(
		"ready",
		path,
		{ token, number: 7, evidence: "diff", reviewedHead: "abc" },
		options,
	);
	assert.equal(execute("status", path).tickets[7].status, "awaiting_merge");
	assert.throws(
		() => execute("merge-ready", path, { token, number: 7 }, options),
		/PR is still a draft/,
	);
	pr.isDraft = false;
	assert.equal(
		execute("merge-ready", path, { token, number: 7 }, options).mergeReady,
		true,
	);
});
test("cleanup runs the checkout's hook against the ticket worktree and only records the outcome", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "cleanup-hook-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const checkout = join(dir, "checkout");
	const worktree = join(dir, "tickets-pilot-7");
	mkdirSync(checkout);
	mkdirSync(worktree);
	const git = (...args) =>
		execFileSync("git", args, { cwd: worktree, stdio: "ignore" });
	git("init", "-q", "-b", "tickets/pilot/7");
	const config = {
		version: 1,
		repository: "example/project",
		baseBranch: "main",
		codexModel: "test-codex",
		count: 1,
	};
	const writeConfig = (extra) =>
		writeFileSync(
			join(checkout, "toolkit-intake.json"),
			JSON.stringify({ ...config, ...extra }),
		);
	writeConfig({});
	const record = join(dir, "calls.jsonl");
	writeFileSync(
		join(checkout, "cleanup.mjs"),
		`import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + "\\n");\nif (process.env.CLEANUP_MODE === "fail") { console.error("network still in use"); process.exit(1); }\nif (process.env.CLEANUP_MODE === "hang") setTimeout(() => {}, 60_000);\n`,
	);
	// A same-named script in the worktree (PR code) must never be run.
	writeFileSync(join(worktree, "cleanup.mjs"), "process.exit(9);\n");
	const path = join(dir, "state.json");
	execute("init", path, { ...manifest(), cwd: checkout });
	const { token } = execute("acquire", path);
	const options = { github: () => ({ approval, snapshot, pr: () => pull() }) };
	const cleanup = (extra = {}, opts = {}) =>
		execute(
			"cleanup",
			path,
			{ token, number: 7, worktreePath: worktree, ...extra },
			opts,
		);
	assert.throws(cleanup, /reserve ticket first/);
	execute("reserve", path, { token, number: 7, models }, options);
	const statusBefore = execute("status", path).tickets[7].status;
	assert.deepEqual(cleanup(), { ticket: "7", ran: false });

	writeConfig({ cleanupCommand: "cleanup.mjs" });
	assert.throws(() => cleanup({ worktreePath: "relative" }), /absolute/);
	git("symbolic-ref", "HEAD", "refs/heads/other");
	assert.throws(cleanup, /worktree is on other, not tickets\/pilot\/7/);
	git("symbolic-ref", "HEAD", "refs/heads/tickets/pilot/7");
	assert.throws(() => cleanup({ token: "stale" }), /lease/);

	assert.deepEqual(cleanup(), { ticket: "7", ran: true, ok: true });
	const [call] = readFileSync(record, "utf8")
		.trim()
		.split("\n")
		.map(JSON.parse);
	assert.deepEqual(call, {
		args: [realpathSync(worktree), "tickets/pilot/7", "7"],
		cwd: realpathSync(worktree),
	});
	let ticket = execute("status", path).tickets[7];
	assert.equal(ticket.cleanup.ok, true);
	assert.equal(ticket.status, statusBefore);

	process.env.CLEANUP_MODE = "fail";
	t.after(() => delete process.env.CLEANUP_MODE);
	const failed = cleanup();
	assert.equal(failed.ok, false);
	assert.match(failed.error, /network still in use/);
	ticket = execute("status", path).tickets[7];
	assert.equal(ticket.cleanup.ok, false);
	assert.equal(ticket.status, statusBefore);

	process.env.CLEANUP_MODE = "hang";
	const hung = cleanup({}, { cleanupTimeout: 300 });
	assert.equal(hung.ok, false);
	assert.match(hung.error, /timed out/);
	assert.equal(execute("status", path).tickets[7].status, statusBefore);
	delete process.env.CLEANUP_MODE;

	symlinkSync(join(worktree, "cleanup.mjs"), join(checkout, "escape.mjs"));
	writeConfig({ cleanupCommand: "escape.mjs" });
	assert.throws(cleanup, /cleanup command escapes the checkout/);
});
function ghHarness(outcomes, { kind = "read" } = {}) {
	const calls = [],
		sleeps = [],
		logs = [];
	const gh = createGh({
		spawn: (command, args) => {
			calls.push([command, ...args]);
			const outcome = outcomes.shift();
			if (outcome instanceof Error) throw outcome;
			return outcome;
		},
		sleep: (ms) => sleeps.push(ms),
		log: (line) => logs.push(line),
	});
	return {
		// `kind: null` calls the wrapper with no classification at all.
		run: () =>
			kind === null
				? gh(["issue", "view", "7"])
				: gh(["issue", "view", "7"], { kind }),
		calls,
		sleeps,
		logs,
	};
}
const ghFailure = (stderr, extra = {}) =>
	Object.assign(new Error("Command failed: gh"), { stderr, ...extra });
test("read-only gh calls retry transient failures with backoff and succeed", () => {
	for (const failure of [
		ghFailure("HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)"),
		ghFailure(
			'Post "https://api.github.com/graphql": dial tcp 1.2.3.4:443: i/o timeout',
		),
		Object.assign(new Error("spawnSync gh ETIMEDOUT"), {
			code: "ETIMEDOUT",
			stderr: "",
		}),
	]) {
		assert.ok(isTransientGhFailure(failure));
		const h = ghHarness([failure, "ok"]);
		assert.equal(h.run(), "ok");
		assert.equal(h.calls.length, 2);
		assert.deepEqual(h.calls[0], ["gh", "issue", "view", "7"]);
		assert.deepEqual(h.sleeps, [GH_RETRY_BACKOFF_MS[0]]);
		assert.equal(h.logs.length, 1);
		assert.match(h.logs[0], /^gh issue view 7: transient failure \(/);
		assert.match(h.logs[0], /retrying in 2000 ms \(attempt 2 of 3\)$/);
	}
});
test("gh does not retry 404, other 4xx or authentication failures", () => {
	for (const stderr of [
		"HTTP 404: Not Found (https://api.github.com/repos/example/project/issues/7)",
		"HTTP 422: Validation Failed",
		"gh: Bad credentials (HTTP 401)",
		"To get started with GitHub CLI, please run:  gh auth login",
		"HTTP 503 after HTTP 403 rate limit exceeded",
	]) {
		const h = ghHarness([ghFailure(stderr), "ok"]);
		assert.throws(h.run, (error) => error.stderr === stderr);
		assert.equal(h.calls.length, 1);
		assert.deepEqual(h.sleeps, []);
		assert.deepEqual(h.logs, []);
	}
	const h = ghHarness([ghFailure("something else went wrong"), "ok"]);
	assert.throws(h.run, /Command failed/);
	assert.equal(h.calls.length, 1);
});
test("gh write calls are never retried, even on a transient failure", () => {
	// An unclassified call is treated as a write: never retried.
	for (const kind of ["write", null]) {
		const h = ghHarness([ghFailure("HTTP 502: Bad Gateway"), "ok"], { kind });
		assert.throws(h.run, /Command failed/);
		assert.equal(h.calls.length, 1);
		assert.deepEqual(h.sleeps, []);
		assert.deepEqual(h.logs, []);
	}
});
test("gh gives up after the bounded retry budget and rethrows the last failure", () => {
	const last = ghFailure("HTTP 500: Internal Server Error (third)");
	const h = ghHarness([
		ghFailure("HTTP 500: first"),
		ghFailure("HTTP 500: second"),
		last,
		"never reached",
	]);
	assert.throws(h.run, (error) => error === last);
	assert.equal(h.calls.length, GH_RETRY_BACKOFF_MS.length + 1);
	assert.deepEqual(h.sleeps, [...GH_RETRY_BACKOFF_MS]);
	assert.deepEqual(
		h.logs.map((line) => /\(attempt (\d) of 3\)$/.exec(line)?.[1]),
		["2", "3"],
	);
	// Three 60 s attempts plus backoff stay well inside the 600 s step timeout.
	assert.ok(
		GH_RETRY_BACKOFF_MS.reduce((sum, ms) => sum + ms, 0) + 3 * 60_000 <
			600_000 / 2,
	);
});
test("github() declares every read and write to the gh wrapper and reports progress", () => {
	const kinds = [],
		progress = [];
	const data = {
		number: 7,
		title: "t",
		body: "",
		comments: [],
		labels: [{ name: "ready-for-agent" }],
		state: "OPEN",
		url: "u",
		assignees: [],
	};
	const api = github(
		"example/project",
		(args, options) => {
			kinds.push([args.slice(0, 2).join(" "), options?.kind]);
			if (args[0] === "api") return "[[]]";
			return JSON.stringify(data);
		},
		{ progress: (line) => progress.push(line) },
	);
	api.issue(7);
	api.listReady();
	api.returnToTriage(7, "edited");
	assert.deepEqual(kinds, [
		["issue view", "read"],
		["api --paginate", "read"],
		["api --paginate", "read"],
		["issue edit", "write"],
		["issue comment", "write"],
	]);
	assert.deepEqual(progress, [
		"reading issue #7",
		"listing open ready-for-agent issues",
		"returning #7 to triage",
	]);
	assert.equal(typeof ghRead, "function");
	assert.equal(typeof ghWrite, "function");
});
test("fix from awaiting_merge needs a free slot, clears the reviewed head and counts a cycle", () => {
	const s = newBatch({ ...manifest(), tickets: [7, 8, 9, 10] });
	worker(s, 7);
	changeTicket(s, 7, "review", { evidence: "tests" });
	s.tickets[7].pr = 17;
	changeTicket(s, 7, "ready", { evidence: "review", reviewedHead: "abc" });
	for (const n of [8, 9, 10]) worker(s, n);
	assert.throws(
		() => changeTicket(s, 7, "fix", { reason: "ADR describes wrong order" }),
		/no execution slot/,
	);
	assert.equal(s.tickets[7].status, "awaiting_merge");
	assert.equal(s.tickets[7].fixCycles, 0);
	assert.equal(s.tickets[7].reviewedHead, "abc");
	changeTicket(s, 8, "block", { reason: "stopped", workerStopped: true });

	const fixed = changeTicket(s, 7, "fix", {
		reason: "ADR describes wrong order",
	});
	assert.equal(fixed.status, "implementing");
	assert.equal(fixed.workerActive, true);
	assert.equal(fixed.fixCycles, 1);
	assert.equal(fixed.reviewedHead, null);
	assert.equal(disposition(s).slots, 0);
	changeTicket(s, 7, "review", { evidence: "tests" });
	assert.throws(
		() => changeTicket(s, 7, "ready", { evidence: "review" }),
		/reviewedHead required/,
	);
	changeTicket(s, 7, "ready", { evidence: "review", reviewedHead: "def" });
	changeTicket(s, 7, "fix", { reason: "second finding" });
	changeTicket(s, 7, "review", { evidence: "tests" });
	changeTicket(s, 7, "ready", { evidence: "review", reviewedHead: "ghi" });

	const blocked = changeTicket(s, 7, "fix", { reason: "third finding" });
	assert.equal(blocked.status, "blocked");
	assert.equal(blocked.repairLimitReached, true);
	assert.equal(blocked.previousStatus, "reviewing");
	assert.equal(blocked.workerActive, false);
	assert.equal(blocked.reviewedHead, null);
	assert.equal(blocked.fixCycles, 2);
});
test("fix is still rejected from queued, implementing, blocked and completed", () => {
	const s = newBatch(manifest());
	const fix = (n) => () => changeTicket(s, n, "fix", { reason: "finding" });
	assert.throws(fix(8), /invalid in queued/);
	worker(s, 7);
	assert.throws(fix(7), /invalid in implementing/);
	changeTicket(s, 7, "block", { reason: "permission" });
	assert.throws(fix(7), /invalid in blocked/);
	s.tickets[9].status = "completed";
	assert.throws(fix(9), /invalid in completed/);
});
test("block with launchResolved clears an uncertain launch only without a saved or active agent", () => {
	const s = newBatch(manifest());
	changeTicket(s, 7, "reserve", runtime);
	const resolve = (data) =>
		changeTicket(s, 7, "block", {
			reason: "issue closed before any agent was created",
			launchResolved: true,
			evidence: "list_agents by launchKey is empty; old controller exited",
			...data,
		});
	assert.throws(() => resolve(), /stopped worker/);
	assert.equal(s.tickets[7].launchUncertain, true);
	changeTicket(s, 7, "block", { reason: "interrupted", workerStopped: true });
	assert.equal(s.tickets[7].launchUncertain, true);
	assert.throws(
		() => changeTicket(s, 7, "resume", { evidence: "retry" }),
		/uncertain/,
	);
	assert.throws(() => resolve({ launchResolved: false }), /must be true/);
	assert.throws(() => resolve({ evidence: " " }), /evidence required/);
	assert.equal(s.tickets[7].launchUncertain, true);

	const cleared = resolve();
	assert.equal(cleared.status, "blocked");
	assert.equal(cleared.launchUncertain, false);
	assert.equal(cleared.workerActive, false);
	assert.match(cleared.launchResolution.evidence, /launchKey/);
	assert.ok(Number.isFinite(Date.parse(cleared.launchResolution.at)));
	const resumed = changeTicket(s, 7, "resume", {
		evidence: "operator authorised a fresh launch",
	});
	assert.equal(resumed.status, "implementing");

	// A saved agent is reconciled through attach, never disowned here.
	worker(s, 8);
	changeTicket(s, 8, "block", { reason: "stopped", workerStopped: true });
	s.tickets[8].launchUncertain = true;
	assert.throws(
		() =>
			changeTicket(s, 8, "block", {
				reason: "no agent",
				launchResolved: true,
				evidence: "listing empty",
			}),
		/attach/,
	);
	assert.equal(s.tickets[8].launchUncertain, true);
	// Stopping the reservation and resolving its launch may share one call.
	changeTicket(s, 9, "reserve", runtime);
	const single = changeTicket(s, 9, "block", {
		reason: "launch never happened",
		workerStopped: true,
		launchResolved: true,
		evidence: "no agent for the launchKey; creation call failed",
	});
	assert.equal(single.launchUncertain, false);
	assert.equal(single.workerActive, false);
});
test("complete retires a closed ticket without a PR on evidence and refuses unsafe states", () => {
	const s = newBatch(manifest());
	const complete = (n, data) => () => changeTicket(s, n, "complete", data);
	const duplicate = {
		evidence: "maintainer closed #9 as a duplicate of #2",
		closeReason: "duplicate",
		duplicateOf: "#2",
	};
	assert.throws(complete(9, { ...duplicate, evidence: "" }), /evidence/);
	assert.throws(complete(9, { evidence: "e" }), /closeReason required/);
	assert.throws(complete(9, { evidence: "e", closeReason: "Dup!" }), /slug/);
	assert.throws(
		complete(9, { evidence: "e", closeReason: "duplicate" }),
		/duplicateOf required/,
	);
	assert.throws(
		complete(9, { evidence: "e", closeReason: "manual", duplicateOf: 2 }),
		/only applies/,
	);
	assert.throws(complete(9, { ...duplicate, duplicateOf: 9 }), /itself/);
	assert.equal(s.tickets[9].status, "queued");

	const done = complete(9, duplicate)();
	assert.equal(done.status, "completed");
	assert.equal(done.duplicateOf, "2");
	assert.equal(done.closeReason, "duplicate");
	assert.equal(done.completedWithoutPr, true);
	assert.equal(done.evidence, duplicate.evidence);
	assert.ok(Number.isFinite(Date.parse(done.completedAt)));
	assert.equal(done.reason, null);
	assert.equal(done.blockKind, null);
	assert.throws(complete(9, duplicate), /already completed/);

	const manual = {
		evidence: "operator applied it by hand",
		closeReason: "manual",
	};
	changeTicket(s, 7, "reserve", runtime);
	changeTicket(s, 7, "block", { reason: "closed", workerStopped: true });
	assert.throws(complete(7, manual), /uncertain launch/);
	worker(s, 8);
	assert.throws(complete(8, manual), /worker still active/);
	changeTicket(s, 8, "review", { evidence: "tests" });
	s.tickets[8].pr = 17;
	assert.throws(complete(8, manual), /verified merge/);
	delete s.tickets[8].pr;
	changeTicket(s, 8, "block", { reason: "closed by operator" });
	const finished = complete(8, manual)();
	assert.equal(finished.status, "completed");
	assert.equal(finished.duplicateOf, undefined);
	assert.equal(finished.previousStatus, undefined);
	assert.equal(finished.workerActive, false);
});
test("complete needs a closed issue and releases dependents in sync and selection", (t) => {
	const { path, token } = fixture(t),
		issues = snapshot();
	const options = {
		github: () => ({
			approval,
			snapshot: () => issues,
			issue: (n) => issues[n],
			pr: () => pull(),
		}),
	};
	const request = {
		token,
		number: 7,
		evidence: "closed as a duplicate of #2",
		closeReason: "duplicate",
		duplicateOf: 2,
	};
	assert.throws(
		() => execute("complete", path, request, options),
		/still open/,
	);
	issues[7].state = "CLOSED";
	let synced = execute("sync", path, { token }, options);
	assert.equal(synced.launchable.includes("8"), false);
	assert.match(execute("status", path).tickets[8].reason, /Waiting for #7/);
	assert.deepEqual([...claimedTickets(path, "example/project")].sort(), [
		"7",
		"8",
		"9",
	]);

	const done = execute("complete", path, request, options);
	assert.equal(done.status, "completed");
	synced = execute("sync", path, { token }, options);
	assert.ok(synced.launchable.includes("8"));
	const state = execute("status", path);
	assert.equal(state.tickets[7].status, "completed");
	assert.equal(state.tickets[7].duplicateOf, "2");
	assert.equal(state.tickets[8].status, "queued");
	assert.deepEqual([...claimedTickets(path, "example/project")].sort(), [
		"8",
		"9",
	]);
	assert.throws(() => execute("complete", path, request, options), /already/);
});
test("cleanup against an absent worktree records a durable warning instead of throwing", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "cleanup-absent-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const checkout = join(dir, "checkout");
	mkdirSync(checkout);
	writeFileSync(
		join(checkout, "toolkit-intake.json"),
		JSON.stringify({
			version: 1,
			repository: "example/project",
			baseBranch: "main",
			codexModel: "test-codex",
			count: 1,
			cleanupCommand: "cleanup.mjs",
		}),
	);
	const record = join(dir, "calls.jsonl");
	writeFileSync(
		join(checkout, "cleanup.mjs"),
		`import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(record)}, "ran\\n");\n`,
	);
	const path = join(dir, "state.json");
	execute("init", path, { ...manifest(), cwd: checkout });
	const { token } = execute("acquire", path);
	const options = { github: () => ({ approval, snapshot, pr: () => pull() }) };
	execute("reserve", path, { token, number: 7, models }, options);
	const statusBefore = execute("status", path).tickets[7].status;
	const gone = join(dir, "tickets-pilot-7");
	const cleanup = () =>
		execute("cleanup", path, { token, number: 7, worktreePath: gone });

	const first = cleanup();
	assert.deepEqual(first, {
		ticket: "7",
		ran: false,
		ok: false,
		status: "worktree-absent",
		worktree: gone,
		error: `worktree ${gone} does not exist`,
	});
	assert.equal(existsSync(gone), false);
	assert.equal(existsSync(record), false);
	let ticket = execute("status", path).tickets[7];
	assert.equal(ticket.status, statusBefore);
	assert.equal(ticket.cleanup.status, "worktree-absent");
	assert.equal(ticket.cleanup.ok, false);
	assert.equal(ticket.cleanup.worktree, gone);
	assert.match(ticket.cleanup.at, /^\d{4}-/);
	const { at } = ticket.cleanup;

	// A later call for the same ticket keeps the first sighting rather than
	// reporting success or restamping it.
	assert.deepEqual(cleanup(), first);
	ticket = execute("status", path).tickets[7];
	assert.deepEqual(ticket.cleanup, {
		at,
		ok: false,
		status: "worktree-absent",
		worktree: gone,
		error: `worktree ${gone} does not exist`,
	});
	assert.equal(ticket.status, statusBefore);
	assert.equal(existsSync(gone), false);
});
