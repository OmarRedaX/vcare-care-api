import { isSafeModelText, normaliseForMatch, normaliseForModel } from "../../../../src/pkg/utils/model-text";

describe("pkg/utils/model-text", () => {
    it("should strip control, zero-width, bidi and tag characters and keep newline and tab", () => {
        const hidden = "a\u0000b\u0007c\u200Bd\u202Ee\u2066f\uFEFFg\u{E0041}\u{E007F}h";
        expect(normaliseForModel(hidden)).toBe("abcdefgh");
        expect(normaliseForModel("a\r\nb\rc\td")).toBe("a\nb\nc\td");
        expect(normaliseForModel("e\u0301")).toBe("\u00E9");
    });

    it("should fold case, Arabic letters, digits and punctuation for matching", () => {
        expect(normaliseForMatch("  Chest---PAIN ١٢ ")).toBe("chest pain 12");
        expect(normaliseForMatch("إأآٱىئؤة")).toBe("اااايي\u0648\u0647");
    });

    it.each([
        "see https://example.test", "go to www.example.test", "javascript:alert(1)", "data:text/html", "mailto:x",
        "<script>x</script>", "a </b> tag", "[link](target)", "![image]", "```code```",
        "write to person@example.test", "call +20 100 123 4567", "call (010) 123-4567", "رقم ٠١٠١٢٣٤٥٦٧", "hid\u200Bden",
    ])("should reject %s", (text) => {
        expect(isSafeModelText(text, 1, 200)).toBe(false);
    });

    it.each(["Visit on 2026-01-05 and 2026-02-07", "Blood pressure 120/80, pulse 72", "Pain for 3 days", "a < 5 mg", "متابعة بعد أسبوعين"])(
        "should accept %s", (text) => {
            expect(isSafeModelText(text, 1, 200)).toBe(true);
        });

    it("should bound the length in code points and reject non-strings", () => {
        expect(isSafeModelText("\u{1F600}".repeat(5), 1, 5)).toBe(true);
        expect(isSafeModelText("abcdef", 1, 5)).toBe(false);
        expect(isSafeModelText("", 1, 5)).toBe(false);
        expect(isSafeModelText(7, 1, 5)).toBe(false);
    });
});

describe("pkg/utils/model-text disguised links and numbers", () => {
    it.each([
        ["a fullwidth URL", "see \uFF48\uFF54\uFF54\uFF50\uFF53\uFF1A\uFF0F\uFF0Fexample.test"], ["a fullwidth www", "\uFF57\uFF57\uFF57\uFF0Eexample.test"],
        ["an ideographic full stop", "go to evil\u3002com/login"], ["a domain with a path", "open evil.example.com/login"],
        ["a short link", "open bit.ly/abc"], ["a backslash path", "open evil.com\\login"], ["a data URI with a media type", "data:text/html,x"],
        ["a data URI without one", "data:,hello"], ["a variation selector inside a scheme", "http\uFE0F://example.test"],
        ["fullwidth digits", "call \uFF10\uFF11\uFF10\uFF11\uFF12\uFF13\uFF14\uFF15\uFF16\uFF17\uFF18"], ["en dashes", "call 0100\u2013123\u20134567"],
        ["spaced dashes", "call 0100 - 123 - 4567"], ["slashes", "call 0100/123/4567"], ["variation selectors", "call 0\uFE0F1\uFE0F0\uFE0F0 123 4567"],
        ["keycap digits", "call 0\uFE0F\u20E31\uFE0F\u20E3 0012 34567"], ["underscores", "call 0100_123_4567"], ["a plus sign and a round number", "call +20 100 000 000"],
        ["a leading zero and a round number", "call 0100 555 000"], ["a number split around a large one", "call 0100 5551000"],
        ["a number split around a year range", "call 0100 2019-2021 5"], ["eight plain digits", "call 55512345"],
        ["a slash then a dash", "call 555/123-4567"], ["a slash then a space", "call 555/123 4567"], ["a slash then a dot", "call 555/123.4567"],
        ["a country code before a slash", "+1 555/123 4567"], ["a round area code", "call 100/123-4567"],
        ["a prefix before a slash", "call 0100 555/123"], ["a slash before the prefix", "Tel/0100 555/123"],
    ])("should reject %s", (_name, text) => {
        expect(isSafeModelText(text, 1, 200)).toBe(false);
    });

    it.each([
        "Symptoms recurred in 2019-2021", "Treated 2019 \u2013 2021 and 2023/2024", "Seen on 12.11.2026", "Seen on 12/11/2026 and 1-2-2026",
        "Seen 2026.11.12, review 2026/12/01", "12.11.2026 - 14.11.2026", "Heparin 5 000 000 units", "Dose 5000000 units", "Count 1,000,000 per mL",
        "Count 150 000 000", "Vitamin D 1000-2000 IU", "BP 120/80 - 130/85", "BP 120/80 130/85",
        "BP 120/80, 72", "BP 120/80 72", "BP 120/80-130/85", "BP 120/80 130/85 140/90", "BP 120/180 130/85", "BP 118/76 (72 bpm)", "Lab data: normal", "Metadata: none",
        "Dose 0.5 mg.kg/day", "Take 1 tab b.i.d. for 5 days", "e.g. rest and fluids", "Weight 80 kg / height 175 cm", "Sats 95-98%, pulse 72-80",
    ])("should accept %s", (text) => {
        expect(isSafeModelText(text, 1, 200)).toBe(true);
    });
});
