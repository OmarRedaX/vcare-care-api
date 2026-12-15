/**
 * Text handling around a language model (ai-assist spec 3.6 and 3.7, ADR 0035). Pure: no env, no clock.
 * `normaliseForModel` runs on every user- or doctor-written string before it is sent; `normaliseForMatch` feeds the red-flag
 * matcher; `isSafeModelText` rejects (never repairs) model output that could carry a link, markup or a contact detail.
 */

/** Control characters other than line feed and tab. */
const CONTROL_CHARACTERS = /[^\P{Cc}\n\t]/gu;
/** Invisible and direction-changing characters, and the tag block that can hide instructions. */
const INVISIBLE_CHARACTERS = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;
/** Arabic diacritics, superscript alef and tatweel. */
const ARABIC_MARKS = /[\u064B-\u065F\u0670\u0640]/g;
/** The apostrophe and its look-alikes (acute, grave, primes, modifier letters, curly and fullwidth quotes). */
const APOSTROPHES = /['\u0060\u00B4\u02B9\u02BB-\u02BD\u02C8\u02CA\u02CB\u2018-\u201B\u2032\u2035\uA78C\uFF07\uFF40]/g;
const NOT_LETTER_OR_DIGIT = /[^\p{L}\p{N}]+/gu;

const ARABIC_LETTER_FOLDS: ReadonlyArray<readonly [RegExp, string]> = [
    [/[\u0623\u0625\u0622\u0671]/g, "\u0627"], // alef with hamza, madda or wasla -> alef
    [/[\u0649\u0626]/g, "\u064A"], // alef maqsura, yeh with hamza -> yeh
    [/\u0624/g, "\u0648"], // waw with hamza -> waw
    [/\u0629/g, "\u0647"], // taa marbuta -> heh
];

/** `data:` counts only as a URI scheme (a media type, `;` or `,` follows), so "Lab data: normal" is ordinary text. */
const URL_OR_SCHEME = /:\/\/|www\.|javascript:|mailto:|\bdata:(?:[a-z-]+\/[a-z0-9.+-]+|[;,])/i;
/** A domain followed by a path: three or more labels, or two with a common top-level domain (so "mg.kg/day" is not one). */
const DOMAIN_WITH_PATH = /(?:[\p{L}\p{N}-]+\.){2,}\p{L}{2,}[/\\]|[\p{L}\p{N}-]+\.(?:com|net|org|info|biz|io|co|app|dev|xyz|top|site|online|link|club|shop|live|click|ly|me|ru|cn|tk|ai)[/\\]/iu;
const MARKUP = /<[\p{L}/!]|\]\(|!\[|```/u;
const EMAIL_ADDRESS = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/u;
/** Invisible characters (variation selectors among them) and combining marks: removed from the form that is only examined. */
const IGNORABLE_OR_MARK = /[\p{Default_Ignorable_Code_Point}\p{M}]/gu;
const IDEOGRAPHIC_FULL_STOP = /\u3002/g;

/** What may join the digits of one number: up to three of these. */
const SEPARATOR = String.raw`[\s().\/_\u00B7\u2022\p{Pd}\u2212]`;
const PHONE_NUMBER = new RegExp(String.raw`\+?\d(?:${SEPARATOR}{0,3}\d){6,}`, "u");

const DAY_OR_MONTH = String.raw`(?:0?[1-9]|[12]\d|3[01])`;
const YEAR = String.raw`(?:19|20)\d{2}`;
/** `YYYY-MM-DD` (also with `.` or `/`) and `D.M.YYYY` (also with `/` or `-`). */
const DATE = new RegExp(String.raw`\d{4}-\d{2}-\d{2}|(?<!\d)(?:${YEAR}[./]${DAY_OR_MONTH}[./]${DAY_OR_MONTH}|${DAY_OR_MONTH}([./-])${DAY_OR_MONTH}\1${YEAR})(?!\d)`, "gu");
/** The shape of a blood-pressure reading such as `120/80`. */
const READING = String.raw`[1-9]\d{1,2}\/[1-9]\d{1,2}(?![\d/])`;
/**
 * A reading, not a piece of a longer number: no digit, `/` or `+` touches it, and no group of three or more digits is joined
 * to it on either side (`555/123-4567`, `0100 555/123`). Another reading may follow (`120/80 130/85`).
 */
const BLOOD_PRESSURE = new RegExp(
    String.raw`(?<![\d/+])(?<!(?<!\d\/?)\d{3,}${SEPARATOR}{1,3})${READING}(?!${SEPARATOR}{1,3}(?!${READING})\d{3})`, "gu");

/** Set aside only when no further digits (or a `+`) are joined to them, so a phone number cannot be split around one. */
const isolated = (pattern: string): RegExp =>
    new RegExp(String.raw`(?<![\d+]${SEPARATOR}{0,3})(?:${pattern})(?!${SEPARATOR}{0,3}\d)`, "gu");
const DASH = String.raw`\s{0,2}[\p{Pd}\u2212\/]\s{0,2}`;
const YEAR_RANGE = isolated(`${YEAR}${DASH}${YEAR}`);
const ROUND_NUMBER = String.raw`[1-9]\d*00`;
const ROUND_RANGE = isolated(`${ROUND_NUMBER}${DASH}${ROUND_NUMBER}`);
/** A large number ending `000` that starts with 1-9: plain (`5000000`) or grouped in threes (`5 000 000`). */
const LARGE_NUMBER = isolated(String.raw`[1-9]\d{0,5}000|[1-9]\d{0,2}(?:[ \u00A0,]\d{3})?[ \u00A0,]000`);
/** Stands where a date or number was set aside: not a separator, so its neighbours are not joined. */
const SET_ASIDE = "x";

/** Arabic-Indic (U+0660) and extended Arabic-Indic (U+06F0) digits as ASCII. */
export function toAsciiDigits(text: string): string {
    return text.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (digit) => String(digit.charCodeAt(0) & 0xf));
}

export function normaliseForModel(text: string): string {
    return text.toWellFormed().normalize("NFC").replace(/\r\n?/g, "\n").replace(CONTROL_CHARACTERS, "").replace(INVISIBLE_CHARACTERS, "");
}

/** Lower-cased, folded tokens separated by single spaces, so a phrase can be matched on whole words. */
export function normaliseForMatch(text: string): string {
    // Apostrophes go before NFKC, which turns some look-alikes (the acute accent) into a space plus a mark.
    let folded = normaliseForModel(text).replace(APOSTROPHES, "").normalize("NFKC").toLowerCase().replace(ARABIC_MARKS, "");
    for (const [pattern, replacement] of ARABIC_LETTER_FOLDS) folded = folded.replace(pattern, replacement);
    return toAsciiDigits(folded).replace(NOT_LETTER_OR_DIGIT, " ").trim();
}

/** The number test of `isSafeModelText`: what is left after dates, readings, ranges and large numbers are set aside. */
function holdsPhoneNumber(text: string): boolean {
    let rest = toAsciiDigits(text).replace(DATE, SET_ASIDE);
    for (const pattern of [BLOOD_PRESSURE, YEAR_RANGE, ROUND_RANGE, LARGE_NUMBER]) rest = rest.replace(pattern, SET_ASIDE);
    return PHONE_NUMBER.test(rest);
}

/**
 * True when `value` is a string of `min`..`max` code points that equals its normalised form and, in its NFKC form (look-alike
 * characters folded, invisible ones removed), holds no URL or scheme, domain with a path, markup, email address or phone number.
 */
export function isSafeModelText(value: unknown, min: number, max: number): boolean {
    if (typeof value !== "string") return false;
    const length = [...value].length;
    if (length < min || length > max) return false;
    if (value !== normaliseForModel(value)) return false;
    const examined = value.normalize("NFKC").replace(IDEOGRAPHIC_FULL_STOP, ".").normalize("NFD").replace(IGNORABLE_OR_MARK, "");
    if (URL_OR_SCHEME.test(examined) || DOMAIN_WITH_PATH.test(examined) || MARKUP.test(examined) || EMAIL_ADDRESS.test(examined)) return false;
    return !holdsPhoneNumber(examined);
}
