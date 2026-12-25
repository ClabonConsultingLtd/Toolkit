import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	DEFAULT_LOCAL_VERIFICATION_TIMEOUT_MS,
	MAX_LOCAL_VERIFICATION_TIMEOUT_MS,
	normalizeLocalVerificationTimeoutMs,
	readRepositoryIntakeConfig,
} from "../src/intake-config.mjs";

function configDir(t, extra) {
	const dir = mkdtempSync(join(tmpdir(), "gate-timeout-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(
		join(dir, "toolkit-intake.json"),
		JSON.stringify({
			version: 1,
			repository: "example/project",
			baseBranch: "main",
			codexModel: "test-codex",
			count: 1,
			localVerificationCommand: "gate.mjs",
			...extra,
		}),
	);
	return dir;
}

test("absent localVerificationTimeoutMs keeps the 30000 ms default", (t) => {
	assert.equal(DEFAULT_LOCAL_VERIFICATION_TIMEOUT_MS, 30_000);
	assert.equal(normalizeLocalVerificationTimeoutMs(undefined), 30_000);
	const config = readRepositoryIntakeConfig(configDir(t, {}));
	assert.equal(
		normalizeLocalVerificationTimeoutMs(config.localVerificationTimeoutMs),
		30_000,
	);
});

test("a valid localVerificationTimeoutMs is used, up to the bound", (t) => {
	for (const value of [1, 90_000, MAX_LOCAL_VERIFICATION_TIMEOUT_MS]) {
		const config = readRepositoryIntakeConfig(
			configDir(t, { localVerificationTimeoutMs: value }),
		);
		assert.equal(
			normalizeLocalVerificationTimeoutMs(config.localVerificationTimeoutMs),
			value,
		);
	}
});

test("invalid localVerificationTimeoutMs is rejected by config validation", (t) => {
	for (const value of [
		0,
		-1,
		1.5,
		"60000",
		null,
		true,
		MAX_LOCAL_VERIFICATION_TIMEOUT_MS + 1,
	])
		assert.throws(
			() =>
				readRepositoryIntakeConfig(
					configDir(t, { localVerificationTimeoutMs: value }),
				),
			/localVerificationTimeoutMs must be an integer from 1 to 600000/,
			`value ${JSON.stringify(value)}`,
		);
});
