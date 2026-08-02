export interface PlanModeState {
	enabled: boolean;
	planFilePath: string;
	workflow?: "parallel" | "iterative";
	reentry?: boolean;
	/** Tool set captured on entry, so exit can restore it without caller bookkeeping. */
	previousTools?: string[];
}
