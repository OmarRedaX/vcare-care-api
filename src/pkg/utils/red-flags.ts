/**
 * Red-flag keyword check and the fixed emergency strings (ai-assist spec 3.2 and 3.6, ADR 0035). Pure: no env, no clock. Triage and
 * booking share it, and it works with the AI provider off. There is no negation handling ("no chest pain" matches): a false alarm is
 * accepted, a miss is not. NOT clinically validated: clinical review of the list and the wording is a pre-GA blocker.
 */
import { truncateCodePoints } from "./code-points";
import { normaliseForMatch } from "./model-text";

/** Recorded on the booking audit row; change it whenever a phrase is added or removed. */
export const RED_FLAG_LIST_VERSION = "red-flags.v3";

export const EMERGENCY_MESSAGE_EN =
    "Your description may need urgent medical attention. Do not wait for an appointment. Call your local emergency number or go to the nearest emergency department now.";
export const EMERGENCY_MESSAGE_AR =
    "قد تحتاج حالتك إلى رعاية طبية عاجلة. لا تنتظر موعدا. اتصل برقم الطوارئ المحلي أو توجه إلى أقرب قسم طوارئ الآن.";

const MAX_EXAMINED_CODE_POINTS = 8_000;
/** Arabic word ligatures (U+FDF0 to U+FDFD): one of them expands to as many as 18 characters under NFKC, and none is a red flag. */
const WORD_LIGATURES = /[\uFDF0-\uFDFD]/g;
/**
 * Bound on the normalised text. With the word ligatures blanked no code point normalises to more than 6 UTF-16 units, so a
 * complaint of 4 000 code points (the API limit) is never cut and padding cannot push a red flag past the bound.
 */
const MAX_MATCHED_UNITS = 6 * 4_000;
const ARABIC_CHARACTER = /[\u0600-\u06FF]/;
/** An Arabic word may carry an attached conjunction, preposition or article (and, so, in, to, the and their combinations). */
const ARABIC_PREFIX = "(?:[وف])?(?:لل|[بل]?(?:ال)?)?";

/** Words that may stand between two words of a phrase ("severe pain", "cant even breathe", an Arabic "very"). */
export const RED_FLAG_INTENSIFIERS: { readonly en: readonly string[]; readonly ar: readonly string[] } = {
    en: [
        "very", "really", "so", "severe", "severely", "sharp", "bad", "badly", "terrible", "awful", "intense", "extreme", "extremely",
        "heavy", "heavily", "strong", "even", "properly", "barely",
    ],
    ar: [
        "شديد", "شديدة", "جامد", "جامدة", "قوي", "قوية", "فظيع", "فظيعة", "رهيب", "رهيبة", "حاد", "حادة", "صعب", "جدا", "اوي", "خالص",
        "اكتر",
    ],
};

export const RED_FLAG_PHRASES: Readonly<Record<string, { en: readonly string[]; ar: readonly string[] }>> = {
    heartAndChest: {
        en: [
            "chest pain", "chest pains", "chest pressure", "chest tightness", "tight chest", "chest is tight", "chest feels tight",
            "crushing chest", "chest hurts", "chest is hurting", "pain in my chest", "pain in the chest", "pains in my chest",
            "pains in the chest", "pain in his chest", "pain in her chest", "pressure in my chest", "pressure on my chest",
            "tightness in my chest", "heart attack", "heart attacks",
        ],
        ar: [
            "ألم في الصدر", "ألم بالصدر", "ألم في صدري", "ألم بصدري", "ألم الصدر", "آلام في الصدر", "آلام بالصدر", "أوجاع في الصدر",
            "وجع في الصدر", "وجع في صدري", "وجع بصدري", "وجع الصدر", "صدري بيوجعني", "صدري واجعني", "صدري وجعني", "نغزة في الصدر",
            "نغزة في صدري", "ضغط على صدري", "أزمة قلبية", "أزمات قلبية", "ذبحة صدرية", "جلطة", "جلطات",
        ],
    },
    breathing: {
        en: [
            "cannot breathe", "cant breathe", "can not breathe", "could not breathe", "couldnt breathe", "unable to breathe",
            "not able to breathe", "cant breath", "difficulty breathing", "difficulty in breathing", "trouble breathing",
            "trouble with breathing", "shortness of breath", "short of breath", "struggling to breathe", "struggle to breathe",
            "struggles to breathe", "struggled to breathe", "choking", "choke", "chokes", "choked", "blue lips", "lips are blue",
            "lips turned blue", "lips are turning blue",
        ],
        ar: [
            "مش قادر أتنفس", "مش قادرة أتنفس", "مش عارف أتنفس", "مش عارفة أتنفس", "لا أستطيع التنفس", "مقدرش أتنفس", "ما أقدر أتنفس",
            "مو قادر أتنفس", "مو قادرة أتنفس", "مش باخد نفسي", "نفسي مقطوع", "ضيق تنفس", "ضيق في التنفس", "ضيق نفس", "ضيق في النفس",
            "صعوبة في التنفس", "صعوبة تنفس", "كتمة نفس", "كتمة في النفس", "اختناق", "بتخنق", "بختنق", "شفايفي زرقا", "شفايفه زرقا",
            "شفايفها زرقا", "شفايف زرقا",
        ],
    },
    stroke: {
        en: [
            "stroke", "strokes", "face drooping", "face is drooping", "face droops", "face drooped", "drooping face", "slurred speech",
            "slurring speech", "slurring words", "slurring my words", "speech is slurred", "sudden weakness", "sudden numbness",
            "suddenly weak", "suddenly numb", "one side of my body", "one side of his body", "one side of her body",
            "worst headache of my life", "worst headache of his life", "worst headache of her life", "sudden vision loss",
            "sudden loss of vision",
        ],
        ar: [
            "سكتة دماغية", "تنميل مفاجئ", "خدر مفاجئ", "ضعف مفاجئ", "ثقل في اللسان", "ثقل في الكلام", "لساني تقيل", "لساني ثقيل",
            "كلامي تقيل", "وشي اتعوج", "وشه اتعوج", "وشها اتعوج", "بقي اتعوج", "شلل", "أسوأ صداع", "فقدت النظر فجأة",
        ],
    },
    bleeding: {
        en: [
            "severe bleeding", "bleeding severely", "bleeding heavily", "heavy bleeding", "bleeding a lot", "wont stop bleeding",
            "will not stop bleeding", "doesnt stop bleeding", "does not stop bleeding", "bleeding wont stop", "bleeding will not stop",
            "coughing up blood", "coughing blood", "cough up blood", "coughs up blood", "coughed up blood", "vomiting blood",
            "vomit blood", "vomits blood", "vomited blood", "throwing up blood", "threw up blood", "black stool", "black stools",
        ],
        ar: [
            "نزيف شديد", "نزيف جامد", "نزيف كتير", "نزيف مستمر", "نزيف مش بيقف", "نزيف مش بيوقف", "نزيف مش راضي يقف", "نزيف لا يتوقف",
            "نزيف", "عندي نزيف", "عنده نزيف", "عندها نزيف", "بنزف", "بتقيأ دم", "برجع دم", "بترجع دم", "بيرجع دم", "قيء دم", "استفراغ دم",
            "ترجيع دم", "كحة دم", "بكح دم", "بيكح دم", "براز أسود", "براز لونه أسود",
        ],
    },
    consciousnessAndSeizure: {
        en: [
            "unconscious", "unconsciousness", "passed out", "passing out", "passes out", "pass out", "fainted", "fainting", "faints",
            "not waking up", "not waking", "wont wake up", "will not wake up", "seizure", "seizures", "convulsion", "convulsions",
            "convulsing", "convulsed",
        ],
        ar: [
            "فقدان الوعي", "فقد الوعي", "فقدت الوعي", "فقدت وعيي", "فاقد الوعي", "فاقدة الوعي", "غاب عن الوعي", "غابت عن الوعي",
            "أغمي عليه", "أغمي عليها", "أغمى عليا", "أغمى علي", "مغمى عليه", "مغمى عليها", "إغماء", "تشنجات", "تشنج", "بيتشنج", "بتتشنج",
            "نوبة صرع", "نوبات صرع", "مش بيفوق", "مش بتفوق", "مش بيصحى",
        ],
    },
    allergicReaction: {
        en: [
            "anaphylaxis", "anaphylactic", "throat swelling", "throat is swelling", "throat is swollen", "swollen throat",
            "throat is closing", "throat closing", "tongue swelling", "tongue is swelling", "tongue is swollen", "swollen tongue",
            "swelling of the tongue", "swelling of my tongue", "swelling of the throat",
        ],
        ar: [
            "تورم في الحلق", "ورم في الحلق", "تورم اللسان", "تورم في اللسان", "ورم في اللسان", "حلقي وارم", "زوري وارم", "لساني وارم",
            "لساني ورم", "زوري بيقفل", "حلقي بيقفل", "حساسية شديدة", "صدمة تحسسية",
        ],
    },
    selfHarm: {
        en: [
            "suicide", "suicidal", "kill myself", "killing myself", "end my life", "ending my life", "want to die", "wants to die",
            "wanted to die", "wanting to die", "wanna die", "self harm", "self harming", "self harmed", "hurt myself", "hurting myself",
            "harm myself", "harming myself",
        ],
        ar: [
            "انتحار", "أنتحر", "هنتحر", "عايز أموت", "عايزة أموت", "عاوز أموت", "عاوزة أموت", "أريد أن أموت", "نفسي أموت", "بدي أموت",
            "أبغى أموت", "أقتل نفسي", "هقتل نفسي", "أموت نفسي", "هموت نفسي", "أأذي نفسي", "أذي نفسي", "بأذي نفسي", "إيذاء النفس",
        ],
    },
    poisoning: {
        en: [
            "overdose", "overdoses", "overdosed", "overdosing", "took too many pills", "taken too many pills", "taking too many pills",
            "poisoned", "poisoning", "swallowed poison",
        ],
        ar: [
            "جرعة زائدة", "جرعة زيادة", "تسمم", "اتسمم", "اتسممت", "مسموم", "مسمومة", "بلعت سم", "شربت سم", "أخدت حبوب كتير",
            "أخدت حبوب كتيرة", "أخدت برشام كتير", "بلعت حبوب كتير",
        ],
    },
    traumaAndPregnancy: {
        en: [
            "severe burn", "severe burns", "severely burned", "severely burnt", "badly burned", "badly burnt", "head injury",
            "head injuries", "injured my head", "stiff neck and fever", "stiff neck and a fever", "fever and stiff neck",
            "fever and a stiff neck", "pregnant and bleeding", "bleeding during pregnancy", "bleeding while pregnant",
            "bleeding in pregnancy",
        ],
        ar: [
            "حرق شديد", "حرق جامد", "حروق شديدة", "إصابة في الرأس", "إصابة في الدماغ", "خبطة في الراس", "خبطة على الراس", "خبطة في دماغي",
            "حامل ونزيف", "نزيف أثناء الحمل", "نزيف مع الحمل", "نزيف وأنا حامل",
        ],
    },
};

/** Intensifiers allowed between two words of a phrase. */
const MAX_INTENSIFIERS = 3;
const INTENSIFIER_GAP = `(?: (?:${[...RED_FLAG_INTENSIFIERS.en, ...RED_FLAG_INTENSIFIERS.ar].map(normaliseForMatch).join("|")})){0,${MAX_INTENSIFIERS}} `;

/** One phrase as a pattern over `normaliseForMatch` output; phrases hold letters and spaces only, so nothing needs escaping. */
function phrasePattern(phrase: string, laterWordPrefix: string): string {
    return normaliseForMatch(phrase).split(" ").join(`${INTENSIFIER_GAP}${laterWordPrefix}`);
}

const PHRASE_GROUPS = Object.values(RED_FLAG_PHRASES);
const ENGLISH_PATTERN = PHRASE_GROUPS.flatMap((group) => group.en).map((phrase) => phrasePattern(phrase, "")).join("|");
const ARABIC_PATTERN = PHRASE_GROUPS.flatMap((group) => group.ar).map((phrase) => phrasePattern(phrase, ARABIC_PREFIX)).join("|");

/**
 * Whole tokens only: a phrase never matches inside a longer word. The first word's Arabic prefix stands once, before all
 * Arabic phrases: repeated in every branch it made Arabic text a hundred times slower to reject.
 */
const RED_FLAG_PATTERN = new RegExp(`(?:^| )(?:${ENGLISH_PATTERN}|${ARABIC_PREFIX}(?:${ARABIC_PATTERN}))(?= |$)`);

export function containsArabic(text: string): boolean {
    return ARABIC_CHARACTER.test(text);
}

export function matchRedFlags(text: string): boolean {
    const examined = truncateCodePoints(text, MAX_EXAMINED_CODE_POINTS).replace(WORD_LIGATURES, " ");
    return RED_FLAG_PATTERN.test(normaliseForMatch(examined).slice(0, MAX_MATCHED_UNITS));
}

/** The fixed emergency string in the language of `text` (Arabic when it holds any Arabic character). */
export function emergencyTextFor(text: string): string {
    return containsArabic(text) ? EMERGENCY_MESSAGE_AR : EMERGENCY_MESSAGE_EN;
}

/** The fixed emergency string when `text` matches a red flag, else `null`. */
export function emergencyMessageFor(text: string): string | null {
    return matchRedFlags(text) ? emergencyTextFor(text) : null;
}
