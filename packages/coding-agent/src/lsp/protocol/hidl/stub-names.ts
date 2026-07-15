/**
 * HIDL generated stub names — pure name computation.
 *
 * For each HIDL `interface I<X>`, the toolchain generates a family of
 * C++ stub classes used by the binder transport layer:
 *
 *   - `I<X>`          the user-facing interface (also lives on the Java side)
 *   - `IHw<X>`        binder-aware interface stub
 *   - `BnHw<X>`       server-side binder native helper
 *   - `BpHw<X>`       client-side binder proxy
 *   - `Bs<X>`         passthrough/binderized shim
 *
 * `<X>` is the interface name with the conventional leading `I` dropped
 * (HIDL emits `BnHwComposer` for `IComposer`, not `BnHwIComposer`). When
 * the interface doesn't start with `I` we use the name as-is — that
 * matches what the codegen does for non-`I…` names.
 *
 * Pure functions: no I/O, no LSP, no side effects.
 */

/** Drop the conventional leading `I` to get the stub stem. */
export function stubStem(shortName: string): string {
	return shortName.startsWith("I") && shortName.length > 1 ? shortName.slice(1) : shortName;
}

/**
 * Names to query in the C++ workspace-symbol index when looking for the
 * native side of a HIDL interface. Order is "most likely to surface
 * concrete impls first": the bare interface name, then the binder
 * stubs in conventional order.
 */
export function stubNamesFor(shortName: string): string[] {
	const stem = stubStem(shortName);
	return [shortName, `BnHw${stem}`, `BpHw${stem}`, `IHw${stem}`, `Bs${stem}`];
}
