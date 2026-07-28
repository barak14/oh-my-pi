import type { RecordValueHint, SettingDescriptor, SettingOption, SettingsModel } from "@omp-desktop/protocol";
import { Settings, settings, validateProviderMaxInFlightRequests } from "../../../config/settings";
import {
	getDefault,
	getEnumValues,
	getPathsForTab,
	getType,
	getUi,
	SETTING_TABS,
	SETTINGS_SCHEMA,
	type SettingPath,
	type SettingTab,
	type SubmenuOption,
	TAB_GROUPS,
	TAB_METADATA,
} from "../../../config/settings-schema";

function mapOptions(options: ReadonlyArray<SubmenuOption>): SettingOption[] {
	return options.map(option => ({
		value: option.value,
		label: option.label,
		...(option.description === undefined ? {} : { description: option.description }),
	}));
}

/**
 * Entry-shape hints for `record` settings, so the desktop client can render a
 * key/value editor instead of a raw JSON textarea. Records without a hint fall
 * back to JSON editing client-side.
 */
const RECORD_HINTS: Partial<Record<SettingPath, RecordValueHint>> = {
	"providers.maxInFlightRequests": {
		kind: "number",
		options: null,
		keyHint: "provider id",
		valueHint: "max requests",
	},
	"auth.accountScope": {
		kind: "string",
		options: null,
		keyHint: "provider id",
		valueHint: "account email or id",
	},
	"retry.fallbackChains": {
		kind: "list",
		options: null,
		keyHint: "role, model, or provider/*",
		valueHint: "fallback selectors, comma-separated",
	},
	"tools.approval": {
		kind: "string",
		options: [
			{ value: "allow", label: "Allow", description: "Auto-approve this tool" },
			{ value: "prompt", label: "Prompt", description: "Require confirmation" },
			{ value: "deny", label: "Deny", description: "Block this tool" },
		],
		keyHint: "tool name",
	},
};

function conditionVisible(name?: string): boolean {
	switch (name) {
		case "hasImageProtocol":
			return false;
		case "advisorEnabled":
			try {
				return settings.get("advisor.enabled") === true;
			} catch {
				return false;
			}
		case "hindsightActive":
			try {
				return settings.get("memory.backend") === "hindsight";
			} catch {
				return false;
			}
		case "mnemopiActive":
			try {
				return settings.get("memory.backend") === "mnemopi";
			} catch {
				return false;
			}
		case "autolearnActive":
			try {
				return settings.get("autolearn.enabled") === true;
			} catch {
				return false;
			}
		case "autoThinkingActive":
			try {
				return settings.get("defaultThinkingLevel") === "auto";
			} catch {
				return false;
			}
		case "planModeEnabled":
			try {
				return settings.get("plan.enabled") === true;
			} catch {
				return false;
			}
		default:
			return true;
	}
}

function descriptorFor(path: SettingPath): SettingDescriptor | null {
	const ui = getUi(path);
	if (!ui) return null;

	const type = getType(path);
	let control: SettingDescriptor["control"];
	let options: SettingOption[] | null = null;
	let runtimeOptions = false;

	switch (type) {
		case "boolean":
			control = "toggle";
			break;
		case "enum":
			control = "select";
			options =
				ui.options && ui.options !== "runtime"
					? mapOptions(ui.options)
					: (getEnumValues(path) ?? []).map(value => ({ value, label: value }));
			break;
		case "number":
			if (!ui.options || ui.options === "runtime" || ui.options.length === 0) return null;
			control = "select";
			options = mapOptions(ui.options);
			break;
		case "string":
			if (ui.options === "runtime") {
				control = "text";
				runtimeOptions = true;
			} else if (ui.options) {
				control = "select";
				options = mapOptions(ui.options);
			} else {
				control = "text";
			}
			break;
		case "record":
			control = "json";
			break;
		default:
			return null;
	}

	return {
		path,
		tab: ui.tab,
		group: ui.group ?? null,
		label: ui.label,
		description: ui.description,
		type,
		control,
		options,
		recordValue: type === "record" ? RECORD_HINTS[path] : undefined,
		runtimeOptions,
		default: getDefault(path),
		value: settings.get(path),
		isConfigured: settings.isConfigured(path),
		visible: conditionVisible(ui.condition),
	};
}

function groupRank(path: SettingPath, tab: SettingTab): number {
	const group = getUi(path)?.group;
	if (!group) return -1;
	const order = TAB_GROUPS[tab];
	const index = order.indexOf(group);
	return index >= 0 ? index : order.length;
}

export async function model(): Promise<SettingsModel> {
	await Settings.init();

	const tabs = SETTING_TABS.map(tab => ({
		id: tab,
		label: TAB_METADATA[tab].label,
		groups: [...TAB_GROUPS[tab]],
	}));
	const descriptors: SettingDescriptor[] = [];
	for (const tab of SETTING_TABS) {
		const paths = getPathsForTab(tab).sort((left, right) => groupRank(left, tab) - groupRank(right, tab));
		for (const path of paths) {
			const descriptor = descriptorFor(path);
			if (descriptor) descriptors.push(descriptor);
		}
	}
	return { tabs, settings: descriptors };
}

export async function set(path: string, value: unknown): Promise<SettingsModel> {
	await Settings.init();
	if (!(path in SETTINGS_SCHEMA)) throw new Error(`Unknown setting path: ${path}`);

	const settingPath = path as SettingPath;
	const type = getType(settingPath);
	let normalizedValue = value;
	switch (type) {
		case "boolean":
			if (typeof value !== "boolean") throw new Error(`Invalid value for ${path}: expected a boolean`);
			break;
		case "number":
			if (typeof value !== "number" || !Number.isFinite(value)) {
				throw new Error(`Invalid value for ${path}: expected a finite number`);
			}
			break;
		case "enum": {
			const validValues = getEnumValues(settingPath);
			if (typeof value !== "string" || !validValues?.includes(value)) {
				throw new Error(
					`Invalid value for ${path}: expected one of ${validValues?.join(", ") ?? "the declared values"}`,
				);
			}
			break;
		}
		case "string":
			if (typeof value !== "string") throw new Error(`Invalid value for ${path}: expected a string`);
			break;
		case "array":
			if (!Array.isArray(value)) throw new Error(`Invalid value for ${path}: expected an array`);
			break;
		case "record":
			if (value === null || typeof value !== "object" || Array.isArray(value)) {
				throw new Error(`Invalid value for ${path}: expected an object`);
			}
			if (settingPath === "providers.maxInFlightRequests") {
				normalizedValue = validateProviderMaxInFlightRequests(value);
			}
			break;
	}

	settings.set(settingPath, normalizedValue as never);
	return await model();
}
