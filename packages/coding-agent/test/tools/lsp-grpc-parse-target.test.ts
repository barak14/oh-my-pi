import { describe, expect, it } from "bun:test";
import { parseGrpcTarget } from "@oh-my-pi/pi-coding-agent/lsp/protocol/grpc/parse-target";

describe("parseGrpcTarget", () => {
	it("parses a single-segment-package FQN", () => {
		const r = parseGrpcTarget("cloud.PaymentService");
		if ("error" in r) throw new Error(`expected ok, got ${r.error}`);
		expect(r.pkg).toBe("cloud");
		expect(r.name).toBe("PaymentService");
		expect(r.fqn).toBe("cloud.PaymentService");
	});

	it("parses a multi-segment-package FQN", () => {
		const r = parseGrpcTarget("cloud.eftpos.v1.PaymentService");
		if ("error" in r) throw new Error(`expected ok, got ${r.error}`);
		expect(r.pkg).toBe("cloud.eftpos.v1");
		expect(r.name).toBe("PaymentService");
		expect(r.fqn).toBe("cloud.eftpos.v1.PaymentService");
	});

	it("parses a bare short name", () => {
		const r = parseGrpcTarget("PaymentService");
		if ("error" in r) throw new Error(`expected ok, got ${r.error}`);
		expect(r.pkg).toBeNull();
		expect(r.name).toBe("PaymentService");
		expect(r.fqn).toBe("PaymentService");
	});

	it("trims surrounding whitespace", () => {
		const r = parseGrpcTarget("  PaymentService  ");
		if ("error" in r) throw new Error(`expected ok, got ${r.error}`);
		expect(r.name).toBe("PaymentService");
	});

	it("errors on empty input", () => {
		const r = parseGrpcTarget("");
		expect("error" in r).toBe(true);
	});

	it("errors on whitespace-only input", () => {
		const r = parseGrpcTarget("   \t  ");
		expect("error" in r).toBe(true);
	});

	it("errors on non-identifier characters", () => {
		const r = parseGrpcTarget("Payment-Service");
		expect("error" in r).toBe(true);
		if ("error" in r) expect(r.error).toContain("Payment-Service");
	});

	it("errors on numeric-prefix short name", () => {
		const r = parseGrpcTarget("1PaymentService");
		expect("error" in r).toBe(true);
	});

	it("errors on numeric-prefix segment in FQN", () => {
		const r = parseGrpcTarget("cloud.1pkg.PaymentService");
		expect("error" in r).toBe(true);
	});

	it("errors on trailing dot", () => {
		const r = parseGrpcTarget("cloud.eftpos.");
		expect("error" in r).toBe(true);
	});

	it("errors on leading dot", () => {
		const r = parseGrpcTarget(".PaymentService");
		expect("error" in r).toBe(true);
	});

	it("errors on doubled dot", () => {
		const r = parseGrpcTarget("cloud..PaymentService");
		expect("error" in r).toBe(true);
	});
});
