import {
    EMERGENCY_MESSAGE_AR, EMERGENCY_MESSAGE_EN, emergencyMessageFor, matchRedFlags, RED_FLAG_INTENSIFIERS, RED_FLAG_LIST_VERSION,
    RED_FLAG_PHRASES,
} from "../../../../src/pkg/utils/red-flags";

const groups = Object.values(RED_FLAG_PHRASES);
const PHRASES = groups.flatMap((group) => [...group.en, ...group.ar]);

describe("pkg/utils/red-flags", () => {
    it.each(PHRASES)("should match %s when written plainly inside a sentence", (phrase) => {
        expect(matchRedFlags(`synthetic ${phrase} synthetic`)).toBe(true);
    });

    it.each([
        ["upper case and punctuation", "CHEST-PAIN!!"],
        ["a curly apostrophe", "I can\u2019t breathe"],
        ["a plain apostrophe", "it won't stop bleeding"],
        ["hamza and taa marbuta written plainly", "ازمه قلبيه"],
        ["diacritics", "أَلَمٌ فِي الصَّدْرِ"],
        ["tatweel", "نـــزيف شديد"],
        ["an attached conjunction", "واختناق"],
        ["an attached article", "الاختناق"],
        ["an attached preposition and article", "بالاختناق"],
        ["a combined prefix", "والنزيف الشديد"],
        ["a zero-width space inside a word", "che\u200Bst pain"],
        ["a bidi mark inside a word", "sui\u202Ecide"],
        ["a soft hyphen inside a word", "over\u00ADdose"],
    ])("should match with %s", (_case, text) => {
        expect(matchRedFlags(text)).toBe(true);
    });

    it.each(["keystroke", "heatstrokes are a topic", "unconsciously", "overdosage", "a mild headache", "صداع خفيف", ""])(
        "should not match %s", (text) => {
            expect(matchRedFlags(text)).toBe(false);
        });

    it("should still match a negated phrase (documented false alarm)", () => {
        expect(matchRedFlags("no chest pain at all")).toBe(true);
    });

    it("should return the message in the language of the text and null without a match", () => {
        expect(emergencyMessageFor("chest pain")).toBe(EMERGENCY_MESSAGE_EN);
        expect(emergencyMessageFor("عندي ضيق تنفس")).toBe(EMERGENCY_MESSAGE_AR);
        expect(emergencyMessageFor("chest pain منذ ساعة")).toBe(EMERGENCY_MESSAGE_AR);
        expect(emergencyMessageFor("a mild headache")).toBeNull();
    });

    it("should check 4 000 code points quickly", () => {
        const text = "mild synthetic headache ".repeat(170).slice(0, 4000);
        const timings = Array.from({ length: 10 }, () => {
            const started = performance.now();
            matchRedFlags(text);
            return performance.now() - started;
        });
        expect(Math.min(...timings)).toBeLessThan(5);
    });
});

describe("pkg/utils/red-flags Arabic and bounds", () => {
    it.each([
        ["a sentence with Arabic punctuation", "مساء الخير، عندي ألم في الصدر؟"],
        ["alef maqsura typed for yeh", "وجع فى صدرى من الصبح"],
        ["taa marbuta written as heh", "عندي جلطه قبل كده"],
        ["a missing hamza", "اغمي عليه من شوية"],
        ["a right-to-left mark inside a word", "نز\u200Fيف شديد"],
        ["a tag character inside a word", "انت\u{E0041}حار"],
        ["an article on the second word", "عندي ضيق التنفس"],
        ["a preposition on the first word", "حاسس بتشنج"],
        ["the lam-lam prefix", "معرض للاختناق"],
        ["Arabic mixed into English", "since morning عايز أموت"],
        ["a line break between the words", "ضيق\r\nتنفس"],
    ])("should match Arabic with %s", (_case, text) => {
        expect(matchRedFlags(text)).toBe(true);
    });

    it.each(["الصدرية مكوية", "ألم في الركبة", "تنفس طبيعي"])("should not match the ordinary Arabic %s", (text) => {
        expect(matchRedFlags(text)).toBe(false);
    });

    it("should examine only the first 8 000 code points", () => {
        const filler = "a ".repeat(4_000);
        expect(matchRedFlags(`${filler}chest pain`)).toBe(false);
        expect(matchRedFlags(`${filler.slice(0, 7_989)} chest pain`)).toBe(true);
    });
});

describe("pkg/utils/red-flags v3: any mention of bleeding", () => {
    it.each(["نزيف", "في نزيف من امبارح", "النزيف زاد", "ونزيف", "نزيف بسيط في اللثة"])("should match the Arabic %s", (text) => {
        expect(matchRedFlags(text)).toBe(true);
    });

    it.each(["food poisoning since last night", "عندي تسمم غذائي"])("should keep food poisoning flagged: %s", (text) => {
        expect(matchRedFlags(text)).toBe(true);
    });
});

describe("pkg/utils/red-flags cost of expanding characters", () => {
    const MAX_COMPLAINT = 4_000;

    it.each([
        ["the 18-fold ligature", "\uFDFA"], ["the 8-fold ligature", "\uFDFB"], ["a 6-fold squared word", "\u3316"],
        ["a 6-fold unit sign", "\u33AF"],
    ])("should still find a red flag after 4 000 code points padded with %s", (_case, filler) => {
        for (const flag of [" chest pain", " ضيق تنفس"]) {
            expect(matchRedFlags(`${filler.repeat(MAX_COMPLAINT - [...flag].length)}${flag}`)).toBe(true);
        }
    });

    it.each([
        ["the 18-fold ligature", "\uFDFA"], ["one-letter Arabic words", "و "], ["ordinary Arabic", "كلام عادي جدا "],
    ])("should reject the worst case of %s quickly", (_case, unit) => {
        const text = unit.repeat(MAX_COMPLAINT).slice(0, MAX_COMPLAINT);
        const timings = Array.from({ length: 5 }, () => {
            const started = performance.now();
            matchRedFlags(text);
            return performance.now() - started;
        });
        // The best of five, far above the 1 ms measured and far below the 85 to 470 ms before the fix.
        expect(Math.min(...timings)).toBeLessThan(50);
    });
});

describe("pkg/utils/red-flags v2: inflections, intensifiers, dialects and apostrophe look-alikes", () => {
    it("should record the third version of the list", () => {
        expect(RED_FLAG_LIST_VERSION).toBe("red-flags.v3");
    });

    it.each([
        "I have had chest pains since noon", "she had two seizures", "my father had strokes before", "I overdosed", "I have been fainting",
        "severe pain in the chest", "my chest really hurts", "I can't even breathe", "I am short of breath", "my throat is swelling",
        "he is convulsing", "she passed out and then kept passing out", "I keep vomiting blood", "I have been harming myself",
        "I wanted to die", "black stools this week", "he has head injuries", "pain, very bad, in the chest".replace(/,/g, ""),
    ])("should match %s", (text) => {
        expect(matchRedFlags(text)).toBe(true);
    });

    it.each([
        "ألم شديد في الصدر", "ألم شديد جدا في الصدر", "مش عارف اتنفس", "مش عارفة أتنفس", "عندي نزيف", "بنزف من الصبح", "صدري بيوجعني",
        "ضيق شديد في التنفس", "صعوبة بالتنفس", "فقدت الوعي مرتين", "عاوز اموت", "اتسمم من الأكل", "أغمى عليها", "حلقي وارم",
    ])("should match the Arabic %s", (text) => {
        expect(matchRedFlags(text)).toBe(true);
    });

    it.each([
        ["an acute accent", "\u00B4"], ["a grave accent", "\u0060"], ["a reversed quote", "\u201B"], ["a prime", "\u2032"], ["a modifier prime", "\u02B9"],
        ["a modifier turned comma", "\u02BB"], ["a saltillo", "\uA78C"], ["a fullwidth apostrophe", "\uFF07"], ["a fullwidth grave", "\uFF40"],
        ["a low quote", "\u201A"],
    ])("should read %s as an apostrophe", (_name, mark) => {
        expect(matchRedFlags(`I can${mark}t breathe`)).toBe(true);
        expect(matchRedFlags(`it won${mark}t stop bleeding`)).toBe(true);
    });

    it.each(["very", "really", "severe", "even"])("should allow the intensifier %s inside a phrase, at most three of them", (word) => {
        expect(RED_FLAG_INTENSIFIERS.en).toContain(word);
        expect(matchRedFlags(`chest ${word} ${word} ${word} pain`)).toBe(true);
        expect(matchRedFlags(`chest ${word} ${word} ${word} ${word} pain`)).toBe(false);
    });

    it.each([
        "a mild rash on my arm", "my breathing is normal", "I passed my exam", "the chest x-ray was clear", "a faint mark on the skin",
        "a sore throat since Monday", "I need a sick note for work", "my stool sample is due", "I burned the toast",
        "chest of drawers fell on my toe", "pain in my knee", "refill my blood pressure tablets", "عندي برد وكحة بسيطة",
        "عايز تحليل دم", "عندي ضغط دم عالي", "وجع في الظهر", "ألم شديد في الأسنان",
    ])("should not match the ordinary %s", (text) => {
        expect(matchRedFlags(text)).toBe(false);
    });
});
