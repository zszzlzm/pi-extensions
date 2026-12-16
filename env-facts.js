/**
 * env-facts (pi port) — structured environment facts with an as-of stamp.
 *
 * Ported from the DSH plugin zszzlzm/dsh-env-facts. The DSH version hooks
 * ctx.systemPrompt.context("WORKING_DIRECTORY"); pi's equivalent is the
 * mutable `sections` map on systemPromptOptions, surfaced by the
 * `before_agent_start` hook. A section named "env" renders as:
 *
 *   <env>
 *   As of 2026-10-25T12:34:56.789Z
 *   cwd: "C:/Users/zszzl"
 *   platform: win32/x64
 *   pi_version: 1.10.0
 *   git_branch: main
 *   session: 019...
 *   </env>
 *
 * (pi wraps every section in its own tag, so unlike the DSH version the
 * "As of" line lives inside <env> rather than above it.)
 *
 * Dedupe safety: pi diffs prompt sections against what the model already
 * has and patches only changed sections. A naive fresh timestamp would
 * change the env section on every run and patch it every run. This port
 * keeps the original per-session cache: the "As of" time is the moment the
 * facts last changed (or were first captured), so the section text stays
 * byte-identical while the environment is stable and pi's section diff has
 * nothing to patch.
 *
 * Fact sources. pi has no DSH sandboxPolicy/approval/webApp equivalents, so
 * those fields are simply omitted — same "missing facts never fail assembly"
 * rule as the original. `model` is intentionally NOT listed here: pi already
 * emits a dedicated <model> section, so repeating it would be redundant.
 *
 *   cwd            ctx.cwd (== systemPromptOptions.cwd)
 *   platform       `${process.platform}/${process.arch}`
 *   pi_version     VERSION from @earendil-works/pi-coding-agent (lazy, optional)
 *   git_branch     `git symbolic-ref --short HEAD` at cwd (optional; omitted on
 *                  detached HEAD, outside a repo, or when git is unavailable)
 *   thinking_level ctx.thinkingLevel (omitted when unset)
 *   session_name   ctx.sessionManager.getSessionName() (omitted when unset)
 *   session        ctx.sessionManager.getSessionId()
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** session id -> { key, text } ; derived cache, the session log stays the source of truth. */
const CACHE = new Map();
/** Lazily resolved pi version; undefined once we know it is unavailable. */
let piVersion;
let piVersionResolved = false;

export default function envFacts(pi) {
	pi.on("before_agent_start", async (event, ctx) => {
		const text = await render(ctx);
		// systemPromptOptions.sections is the mutable map of custom XML-wrapped sections.
		const sections = event.systemPromptOptions.sections;
		if (text) sections.env = text;
		else delete sections.env;
	});
}

async function render(ctx) {
	let sessionId;
	try {
		sessionId = ctx.sessionManager?.getSessionId();
	} catch {
		// optional fact: no session id means no stable cache key; skip the block
		return "";
	}
	const facts = await collect(ctx);
	const key = JSON.stringify(facts);
	let cached = CACHE.get(sessionId);
	if (cached === undefined || cached.key !== key) {
		cached = { key, text: format(facts, new Date().toISOString()) };
		CACHE.set(sessionId, cached);
	}
	return cached.text;
}

async function collect(ctx) {
	const facts = {};
	try {
		facts.cwd = JSON.stringify(ctx.cwd);
	} catch {
		// optional fact: leave it out rather than failing the assembly
	}
	try {
		facts.platform = `${process.platform}/${process.arch}`;
	} catch {
		// optional fact
	}
	const version = await getPiVersion();
	if (version) facts.pi_version = version;
	const branch = await getGitBranch(ctx.cwd);
	if (branch) facts.git_branch = branch;
	try {
		if (typeof ctx.thinkingLevel === "string" && ctx.thinkingLevel.length > 0)
			facts.thinking_level = ctx.thinkingLevel;
	} catch {
		// optional fact
	}
	try {
		const name = ctx.sessionManager?.getSessionName?.();
		if (typeof name === "string" && name.length > 0) facts.session_name = name;
	} catch {
		// optional fact
	}
	try {
		facts.session = String(ctx.sessionManager.getSessionId());
	} catch {
		// optional fact
	}
	return facts;
}

/** pi version via the package export; resolved once, omitted when unavailable. */
async function getPiVersion() {
	if (piVersionResolved) return piVersion;
	piVersionResolved = true;
	try {
		const mod = await import("@earendil-works/pi-coding-agent");
		if (typeof mod.VERSION === "string" && mod.VERSION.length > 0) piVersion = mod.VERSION;
	} catch {
		// optional fact: extension loaded outside the pi alias context, etc.
	}
	return piVersion;
}

/** Current branch at cwd, same probe pi's footer uses; null on detached HEAD / no repo / no git. */
async function getGitBranch(cwd) {
	try {
		const { stdout } = await execFileAsync(
			"git",
			["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"],
			{ cwd, windowsHide: true, timeout: 5000 },
		);
		const branch = stdout.trim();
		return branch.length > 0 ? branch : undefined;
	} catch {
		// optional fact: detached HEAD, not a repo, or git missing
		return undefined;
	}
}

function format(facts, asOf) {
	const lines = Object.entries(facts).map(([key, value]) => `${key}: ${value}`);
	return `As of ${asOf}\n${lines.join("\n")}`;
}