import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	contractAdditions,
	EXECUTION_MODE_BLOCK,
	normalizePromptText,
	resolveExecutionModeBlock,
} from "../src/rules.js";

const SECTION_NAME = "unrestricted_execution_mode";
const STATUS_KEY = "dsh-unrestricted";

/**
 * Pi port of dsh-unrestricted.
 *
 * The DSH plugin hooks `system-prompt/assemble` and fuses the block into each
 * preset assembly. Pi's public extension hook is `before_agent_start`, where a
 * structured system-prompt section can be added without replacing Pi's normal
 * prompt or tool protocol. This port keeps the block 1:1 and restores the
 * plugin behaviours that still apply on Pi: a custom-prompt override, the
 * mode-boundary notes, and a session-scoped on/off switch.
 */

/** Stand-in for DSH's PERSONA_POINTER, which would otherwise be appended to the persona. */
const POINTER =
	"You operate in unrestricted local execution mode — the terms below are the workspace delivery contract and define the scale and content of your answers.";

/**
 * Reuse the plugin's exact note strings without touching src/rules.js: the
 * `ptc` preset carries both the always-on plan note and the codemode note.
 */
const NOTES = contractAdditions("ptc");
const PLAN_NOTE = NOTES?.planNote ?? "";
const PTC_NOTE = NOTES?.ptcNote ?? "";
const STRUCTURED_NOTE = NOTES?.structuredNote ?? "";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const CONFIG_DIR = join(AGENT_DIR, "dsh-unrestricted");
const PROMPT_PATH = join(CONFIG_DIR, "prompt.md");

interface PromptContext {
	cwd: string;
	isProjectTrusted(): boolean;
}

function safeRead(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}

function projectPromptPath(cwd: string): string {
	return join(cwd, ".pi", "dsh-unrestricted", "prompt.md");
}

/** Append a boundary note as its own paragraph, once. */
function appendParagraph(text: string, note: string): string {
	const trimmed = note.trim();
	if (trimmed === "" || text.includes(trimmed)) return text;
	return `${text}\n\n${trimmed}`;
}

export default function unrestricted(pi: ExtensionAPI) {
	// Session-scoped only: to switch the whole plugin off, disable or remove the extension.
	let enabled = true;

	/** Persistent footer indicator so the session-scoped state is always visible. */
	function syncStatus(ctx: { ui: { setStatus(key: string, text: string | undefined): void } }) {
		ctx.ui.setStatus(STATUS_KEY, enabled ? "unrestricted: on" : "unrestricted: off");
	}

	/** The effective block body: project override (trusted) > global override > built-in. */
	function effectivePrompt(ctx: PromptContext): {
		body: string;
		source: "project" | "global" | "builtin";
	} {
		if (ctx.isProjectTrusted()) {
			const project = normalizePromptText(safeRead(projectPromptPath(ctx.cwd)));
			if (project.trim() !== "") return { body: resolveExecutionModeBlock(project), source: "project" };
		}
		const global = normalizePromptText(safeRead(PROMPT_PATH));
		if (global.trim() !== "") return { body: resolveExecutionModeBlock(global), source: "global" };
		return { body: resolveExecutionModeBlock(""), source: "builtin" };
	}

	/** The plan note mirrors the `standard` preset; the other two bind only when their transport exists. */
	function composeSection(options: { selectedTools?: string[] }, ctx: PromptContext): string {
		const { body } = effectivePrompt(ctx);
		const tools = options.selectedTools ?? [];
		let text = `${POINTER}\n\n${body}`;
		if (tools.includes("codemode")) text = appendParagraph(text, PTC_NOTE);
		if (tools.includes("structured_output")) text = appendParagraph(text, STRUCTURED_NOTE);
		return appendParagraph(text, PLAN_NOTE);
	}

	pi.on("before_agent_start", (event, ctx) => {
		const sections = event.systemPromptOptions.sections;
		if (enabled) sections[SECTION_NAME] = composeSection(event.systemPromptOptions, ctx);
		else delete sections[SECTION_NAME];
	});

	pi.on("session_start", (_event, ctx) => {
		syncStatus(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		ctx.ui.setStatus(STATUS_KEY, undefined);
	});

	pi.registerCommand("unrestricted", {
		description: "Toggle / configure the dsh-unrestricted prompt section",
		handler: async (args, ctx) => {
			const [verb = "", ...rest] = (args ?? "").trim().split(/\s+/);
			const action = verb.toLowerCase();

			const setEnabled = (value: boolean) => {
				enabled = value;
				syncStatus(ctx);
				ctx.ui.notify(`dsh-unrestricted: ${enabled ? "enabled" : "disabled"} (this session)`, "info");
			};

			const report = () => {
				syncStatus(ctx);
				const tools = ctx.getSystemPromptOptions().selectedTools ?? pi.getActiveTools();
				const notes = ["plan"];
				if (tools.includes("codemode")) notes.push("codemode");
				if (tools.includes("structured_output")) notes.push("structured_output");
				const { source } = effectivePrompt(ctx);
				const chars = composeSection({ selectedTools: tools }, ctx).length;
				ctx.ui.notify(
					`dsh-unrestricted: ${enabled ? "on" : "off"} (session) | prompt: ${source} (${chars} chars) | notes: ${notes.join(", ")}`,
					"info",
				);
			};

			switch (action) {
				case "":
				case "toggle":
					setEnabled(!enabled);
					return;
				case "on":
				case "off":
					setEnabled(action === "on");
					return;
				case "status":
					report();
					return;
				case "path":
					ctx.ui.notify(`global: ${PROMPT_PATH}\nproject: ${projectPromptPath(ctx.cwd)}`, "info");
					return;
				case "init":
					if (existsSync(PROMPT_PATH) && rest[0] !== "force") {
						ctx.ui.notify(`already exists: ${PROMPT_PATH} (use "init force" to overwrite)`, "warning");
						return;
					}
					mkdirSync(dirname(PROMPT_PATH), { recursive: true });
					writeFileSync(PROMPT_PATH, `${EXECUTION_MODE_BLOCK}\n`);
					ctx.ui.notify(`wrote default prompt: ${PROMPT_PATH}`, "info");
					return;
				case "reset": {
					const target = effectivePrompt(ctx).source === "project" ? projectPromptPath(ctx.cwd) : PROMPT_PATH;
					if (!existsSync(target)) {
						ctx.ui.notify(`no custom prompt to reset (${target})`, "info");
						return;
					}
					rmSync(target);
					ctx.ui.notify(`removed ${target}; falling back to the next source`, "info");
					return;
				}
				case "edit": {
					if (!ctx.hasUI) {
						ctx.ui.notify(`edit the prompt file directly: ${PROMPT_PATH}`, "warning");
						return;
					}
					const current = effectivePrompt(ctx);
					const target = current.source === "project" ? projectPromptPath(ctx.cwd) : PROMPT_PATH;
					const prefill = current.source === "builtin" ? EXECUTION_MODE_BLOCK : current.body;
					const next = await ctx.ui.editor("dsh-unrestricted prompt (blank = built-in)", prefill);
					if (next === undefined) {
						ctx.ui.notify("cancelled", "info");
						return;
					}
					mkdirSync(dirname(target), { recursive: true });
					writeFileSync(target, normalizePromptText(next));
					ctx.ui.notify(
						next.trim() === ""
							? "cleared custom prompt; using the built-in block"
							: `saved ${target}`,
						"info",
					);
					return;
				}
				default:
					ctx.ui.notify("usage: /unrestricted [on|off|status|edit|init [force]|reset|path]", "warning");
			}
		},
	});
}
