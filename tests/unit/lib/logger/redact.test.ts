import { isRedactedKey, normalizeKey, REDACTED_KEYS, redact } from "../../../../src/lib/logger/redact";

/** One row per key: a later module that appends a key must append a row here (spec §3.4.4). */
const EXPECTED_KEYS = [
    "complaintText",
    "cancelReason",
    "examinationNotes",
    "diagnosisText",
    "diagnosisCode",
    "treatmentPlan",
    // records
    "chiefComplaint",
    "followUpInDays",
    "amendments",
    "amendmentReason",
    "allergies",
    "chronicConditions",
    "bloodType",
    "dateOfBirth",
    "gender",
    "objectKey",
    // record-attachments
    "attachmentDescription",
    "downloadUrl",
    "uploadUrl",
    "joinToken",
    "authorization",
    "cookie",
    "setCookie",
    "fullName",
    "displayName",
    "firstName",
    "lastName",
    "email",
    "phone",
    "password",
    "token",
    "accessToken",
    "refreshToken",
    "serviceToken",
    "clientSecret",
    "body",
    "requestBody",
    "headline",
    "bio",
    "reviewNote",
    "suspensionReason",
    "quarantineKey",
    "fields",
    "url",
    "avatarUrl",
    // access spec §7: database URLs carry credentials
    "connectionString",
    "databaseUrl",
    "migrationDatabaseUrl",
    // database error and query internals (#13)
    "detail",
    "where",
    "hint",
    "parameters",
    "bindings",
    "query",
    "sql",
    // ai-assist
    "instructions",
    "prompt",
    "input",
    "output",
    "content",
    "complaint",
    "overview",
    "symptoms",
    "apiKey",
    "openaiApiKey",
];

describe("lib/logger/redact", () => {
    it("should declare exactly the spec REDACTED_KEYS when the module loads", () => {
        expect([...REDACTED_KEYS].sort()).toEqual([...EXPECTED_KEYS].sort());
    });

    it.each(EXPECTED_KEYS)("should redact %s when present at the top level (F7)", (key) => {
        expect(redact({ [key]: "SYNTHETIC-SECRET-VALUE", keep: "visible" })).toEqual({
            [key]: "[REDACTED]",
            keep: "visible",
        });
    });

    it.each([
        ["complaint_text"],
        ["COMPLAINT-TEXT"],
        ["Complaint_Text"],
        ["set-cookie"],
        ["access_token"],
        ["DATE_OF_BIRTH"],
        ["Authorization"],
    ])("should redact the snake_case / kebab-case / upper-case variant %s when keys are normalised", (key) => {
        expect(redact({ [key]: "SYNTHETIC-SECRET-VALUE" })).toEqual({ [key]: "[REDACTED]" });
    });

    it("should normalise keys by lower-casing and removing _ and -", () => {
        expect(normalizeKey("Set-Cookie_Header")).toBe("setcookieheader");
    });

    it("should answer isRedactedKey with the same normalisation the redactor uses (lib/audit relies on it, L6)", () => {
        expect(isRedactedKey("complaint_text")).toBe(true);
        expect(isRedactedKey("Date-Of-Birth")).toBe(true);
        expect(isRedactedKey("consultationId")).toBe(false);
        for (const key of REDACTED_KEYS) {
            expect(isRedactedKey(key)).toBe(true);
        }
    });

    it("should keep a bare description visible and redact only the scoped attachmentDescription key (specialties.description is non-clinical)", () => {
        expect(redact({ description: "visible", attachmentDescription: "SYNTHETIC-ATTACH-DESC-0001" })).toEqual({ description: "visible", attachmentDescription: "[REDACTED]" });
        expect(isRedactedKey("attachment_description")).toBe(true);
        expect(isRedactedKey("description")).toBe(false);
    });

    it("should redact whole objects when a redacted key holds an object", () => {
        expect(redact({ body: { complaintText: "x", other: 1 } })).toEqual({ body: "[REDACTED]" });
    });

    it("should redact nested objects and arrays", () => {
        const input = {
            level1: {
                items: [{ email: "synthetic.patient@example.test", id: 1 }, { phone: "+10000000000", id: 2 }],
                deeper: { allergies: ["synthetic-allergen"] },
            },
        };
        expect(redact(input)).toEqual({
            level1: {
                items: [
                    { email: "[REDACTED]", id: 1 },
                    { phone: "[REDACTED]", id: 2 },
                ],
                deeper: { allergies: "[REDACTED]" },
            },
        });
    });

    it('should return "[Circular]" when a cycle exists', () => {
        const cyclic: Record<string, unknown> = { id: 1 };
        cyclic.self = cyclic;
        expect(redact(cyclic)).toEqual({ id: 1, self: "[Circular]" });
    });

    it("should not mark a shared non-cyclic reference as circular when it appears twice", () => {
        const shared = { id: 1 };
        expect(redact({ a: shared, b: shared })).toEqual({ a: { id: 1 }, b: { id: 1 } });
    });

    it('should return "[Truncated]" when depth exceeds 8', () => {
        let deep: Record<string, unknown> = { leaf: "bottom" };
        for (let index = 0; index < 10; index += 1) {
            deep = { next: deep };
        }
        const rendered = JSON.stringify(redact(deep));
        expect(rendered).toContain("[Truncated]");
        expect(rendered).not.toContain("bottom");

        // Exactly 8 nested objects below the root stay intact.
        let shallow: Record<string, unknown> = { leaf: "kept" };
        for (let index = 0; index < 7; index += 1) {
            shallow = { next: shallow };
        }
        expect(JSON.stringify(redact(shallow))).toContain("kept");
    });

    it("should leave the message string unchanged", () => {
        expect(redact({ message: "email token password" })).toEqual({ message: "email token password" });
        expect(redact("a plain string")).toBe("a plain string");
    });

    it("should serialize an Error found under a key other than error, at any depth, without its message or pg detail (#13)", () => {
        const pgError = Object.assign(new Error('duplicate key value violates unique constraint (SYNTHETIC-ROW-VALUE)'), {
            code: "23505", detail: "Key (email)=(SYNTHETIC-PII) already exists.", where: "SYNTHETIC-WHERE", hint: "SYNTHETIC-HINT", constraint: "uq_example", table: "examples",
        });
        const output = redact({ cause: pgError, nested: { list: [{ err: pgError }] } });
        const text = JSON.stringify(output);
        expect(text).not.toContain("SYNTHETIC");
        expect(output).toMatchObject({ cause: { message: "pg_error:23505", code: "23505", constraint: "uq_example", table: "examples" } });
        expect(output).toMatchObject({ nested: { list: [{ err: { message: "pg_error:23505" } }] } });
    });

    it("should convert dates to ISO strings and pass primitives through", () => {
        expect(redact({ at: new Date("2026-01-01T00:00:00.000Z"), n: 1, b: false, z: null })).toEqual({
            at: "2026-01-01T00:00:00.000Z",
            n: 1,
            b: false,
            z: null,
        });
    });
});
