"""Reliable MIDI lyric language detection (PH regional + international + mixed), key/gender & specialty genre extraction."""
from __future__ import annotations

import re
from typing import Any, Mapping, Optional, Sequence

from app.services.midi.metadata import norm_words

# ---------------------------------------------------------------------------
# 1. Explicit Musical Key & Vocal Gender from MIDI Track Headers / SMF 0x59
# ---------------------------------------------------------------------------

_MELODY_GENDER_KEY_RE = re.compile(
    r"\bmelody\s+([mf])?\s*/\s*([A-G][#b]?)(m|min|maj)?\b",
    re.IGNORECASE,
)
_KUMYOUNG_GENDER_KEY_RE = re.compile(
    r"(?:^|/)([MF])\s*/\s*([A-G][#b]?)(m|min|maj)?\s*/(?:\d+|[A-Z])",
)
_KUMYOUNG_KEY_HEADER_RE = re.compile(
    r"\bkey\s*([+-])?\s*([A-G][#b]?)(m|min|maj)?\s*/",
    re.IGNORECASE,
)
_KUMYOUNG_RAP_RE = re.compile(r"\b(?:rap\s*line|(?:\d+|/)\s*rap)\b", re.IGNORECASE)

# SMF 0xFF 0x59 Key Signature lookup: sf (-7..+7), mi (0=major, 1=minor)
_SMF_MAJOR_KEYS: dict[int, str] = {
    -7: "Cb", -6: "Gb", -5: "Db", -4: "Ab", -3: "Eb", -2: "Bb", -1: "F",
    0: "C", 1: "G", 2: "D", 3: "A", 4: "E", 5: "B", 6: "F#", 7: "C#",
}
_SMF_MINOR_KEYS: dict[int, str] = {
    -7: "Abm", -6: "Ebm", -5: "Bbm", -4: "Fm", -3: "Cm", -2: "Gm", -1: "Dm",
    0: "Am", 1: "Em", 2: "Bm", 3: "F#m", 4: "C#m", 5: "G#m", 6: "D#m", 7: "A#m",
}


def _normalize_key(root: str, mode_suffix: str = "") -> tuple[str, str]:
    clean_root = root[0].upper() + (root[1:] if len(root) > 1 else "")
    low_suf = (mode_suffix or "").lower()
    if low_suf in ("m", "min"):
        return f"{clean_root}m", "Minor"
    return clean_root, "Major"


def extract_midi_key_and_gender(
    track_names: Mapping[int, str],
    smf_key_sig: Optional[tuple[int, int]] = None,
) -> tuple[Optional[str], Optional[str], Optional[str]]:
    """
    Extract (musical_key, musical_key_mode, vocal_gender) strictly from explicit MIDI headers.
    Returns None for any field that is not explicitly encoded.
    """
    key_name: Optional[str] = None
    key_mode: Optional[str] = None
    gender: Optional[str] = None

    values = [v.strip() for v in track_names.values() if v and v.strip()]

    for name in values:
        m = _MELODY_GENDER_KEY_RE.search(name)
        if m:
            g_tok, root, suf = m.group(1), m.group(2), m.group(3) or ""
            if g_tok and gender is None:
                gender = "male" if g_tok.upper() == "M" else "female"
            if root and key_name is None:
                key_name, key_mode = _normalize_key(root, suf)
            continue

        m2 = _KUMYOUNG_GENDER_KEY_RE.search(name)
        if m2:
            g_tok, root, suf = m2.group(1), m2.group(2), m2.group(3) or ""
            if g_tok and gender is None:
                gender = "male" if g_tok.upper() == "M" else "female"
            if root and key_name is None:
                key_name, key_mode = _normalize_key(root, suf)
            continue

        m3 = _KUMYOUNG_KEY_HEADER_RE.search(name)
        if m3 and key_name is None:
            root, suf = m3.group(2), m3.group(3) or ""
            if root:
                key_name, key_mode = _normalize_key(root, suf)

    # Fallback / mode corroboration from standard SMF 0xFF 0x59 Key Signature meta-event.
    if smf_key_sig is not None:
        sf, mi = smf_key_sig
        smf_key = _SMF_MINOR_KEYS.get(sf) if mi == 1 else _SMF_MAJOR_KEYS.get(sf)
        smf_mode = "Minor" if mi == 1 else "Major"
        if key_name is None and smf_key is not None:
            # Skip default C major (0, 0) unless no other key was given AND it's minor;
            # many sequencers emit (0, 0) as a blank placeholder on non-C songs.
            if not (sf == 0 and mi == 0):
                key_name, key_mode = smf_key, smf_mode
        elif key_name is not None and smf_key is not None and smf_key.rstrip("m") == key_name.rstrip("m"):
            key_name, key_mode = smf_key, smf_mode

    return key_name, key_mode, gender


# ---------------------------------------------------------------------------
# 2. Language Classification (Explicit Tags + Unicode Scripts + Lexicons)
# ---------------------------------------------------------------------------

_EXPLICIT_LANG_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\b(?:cebuano|visayan|bisaya)\b", re.IGNORECASE), "Cebuano"),
    (re.compile(r"\b(?:kapampangan|pampango|pampangan)\b", re.IGNORECASE), "Kapampangan"),
    (re.compile(r"\b(?:ilocano|ilokano)\b", re.IGNORECASE), "Ilocano"),
    (re.compile(r"\b(?:hiligaynon|ilonggo)\b", re.IGNORECASE), "Hiligaynon"),
    (re.compile(r"\bwaray(?:-waray)?\b", re.IGNORECASE), "Waray"),
    (re.compile(r"\b(?:bikol|bicol|bikolano|bicolano)\b", re.IGNORECASE), "Bikol"),
    (re.compile(r"\bchavacano\b", re.IGNORECASE), "Chavacano"),
    (re.compile(r"\bpangasinan\b", re.IGNORECASE), "Pangasinan"),
    (re.compile(r"\btagalog\b", re.IGNORECASE), "Tagalog"),
)

# High-signal (weight 2.5) and standard (weight 1.2) diagnostic words per language.
# Intentionally excludes particles shared across all PH languages (sa, na, ko, mo, ka, ba, pa, lang, kay, ni)
# and ultra-short 1-2 letter words that collide across Romance/Asian/PH languages.
_LANG_STRONG: dict[str, frozenset[str]] = {
    "English": frozenset({
        "the", "and", "you", "that", "with", "have", "this", "from", "your", "they",
        "what", "when", "where", "would", "could", "should", "never", "always",
        "there", "their", "through", "because", "before", "every", "about",
        "dont", "cant", "wont", "youre", "ive", "thats", "theres", "been",
        "without", "everything", "nothing", "something", "someone", "tonight", "forever",
    }),
    "Tagalog": frozenset({
        "ang", "mga", "hindi", "naman", "siya", "dahil", "bakit", "sana", "aking",
        "iyong", "natin", "tayo", "talaga", "kailangan", "mahal", "pagibig", "ngayon",
        "kahit", "kapag", "habang", "hanggang", "lamang", "walang", "meron", "mayroon",
        "huwag", "pwede", "puwede", "paano", "saan", "kailan", "tanging", "pangarap",
        "damdamin", "magmahal", "minamahal", "narito", "maghihintay", "akoy", "ikay",
        "tayoy", "nang", "kasi", "tulad", "buhay", "puso", "ikaw",
    }),
    "Cebuano": frozenset({
        "gyud", "jud", "gayud", "kaayo", "kaau", "dili", "kanimo", "kanako", "nako",
        "nimo", "gugma", "higugma", "gihigugma", "unta", "ngano", "nganong", "unsa",
        "unsay", "kinsa", "kinsay", "bisan", "gihapon", "karon", "ugma", "dinhi",
        "didto", "ngadto", "nganhi", "walay", "naay", "adunay", "kining", "kanang",
        "kadtong", "maong", "busa", "apan", "puhon", "bitaw", "tinuod", "kasingkasing",
        "maayong", "palihug", "pahiyom", "inday", "dodong", "higala", "ug",
    }),
    "Kapampangan": frozenset({
        # Modern K-orthography
        "ing", "ding", "deng", "keng", "king", "keka", "kaku", "kanaku", "karela",
        "kekami", "kekayu", "kekatamu", "eku", "eka", "inya", "inyang", "nanu",
        "nanung", "ninu", "ninung", "nukarin", "kapilan", "kaluguran", "lugud",
        "pakamalan", "dakal", "metung", "adwa", "atlu", "ating", "alang", "keni",
        "keta", "karin", "ngeni", "napun", "balamu", "antimo", "dapot", "oneng",
        "nung", "uling", "pung", "yaku", "ikami", "ikayu", "malagu", "masanting",
        "mayap", "maragul", "palsintan", "bengi", "banwa", "manaya", "mako",
        # Classic Spanish-era Bacolor orthography (c / qu / qng)
        "qng", "queng", "quing", "queca", "queka", "cacu", "canacu", "carela",
        "quecami", "quecayu", "quecatamu", "ecu", "eca", "caluguran", "pacamalan",
        "dacal", "queni", "queta", "carin", "yacu", "icami", "icayu", "nucarin",
        "capilan", "maco", "queya", "keya", "canita",
    }),
    "Ilocano": frozenset({
        "dagiti", "ngem", "saan", "haan", "awan", "adda", "addaan", "ayayaten",
        "ayayatenka", "biag", "biagko", "daytoy", "dayta", "daydiay", "sika", "siak",
        "kaniak", "kenka", "kenkuana", "kadakami", "kadakayo", "kadakuada", "ngarud",
        "unay", "laeng", "manen", "ditoy", "sadiay", "gapu", "tapno", "kasano",
        "sadino", "ania", "anya", "kaano", "nasken", "naragsak", "naliday", "napintas",
        "nasingpet", "pusok", "dungngo", "iliw", "mailiw", "agbiag", "agayat", "diak",
        "saanak", "haanak", "iti", "ken",
    }),
    "Hiligaynon": frozenset({
        "gid", "indi", "kag", "sang", "sing", "akon", "aton", "amon", "inyo", "naton",
        "namon", "diin", "ngaa", "palangga", "biskan", "tani", "haw", "subong", "bwas",
        "kaina", "yari", "sadto", "gani", "katahum", "tagipusuon", "kabuhi", "kasubo",
        "upod", "bulig", "hulat",
    }),
    "Waray": frozenset({
        "hin", "han", "ngan", "waray", "hiya", "hira", "gud", "gihap", "ngada",
        "nganhi", "yana", "buwas", "kakulop", "mayda", "mayada", "kinabuhi",
        "maupay", "mahusay", "inop",
    }),
    "Bikol": frozenset({
        "nin", "asin", "dai", "bako", "igwa", "mayo", "padaba", "padangat", "marhay",
        "maray", "saindang", "saimo", "sakuya", "sako", "satuya", "samuya", "saindo",
        "sainda", "ngunyan", "ngonian", "saaga", "kasuudma", "digdi", "duman", "sain",
        "ngata", "tano", "siisay", "nuarin", "alagad", "nanggad", "kaogmahan",
        "kamunduan", "pangaturugan", "namomotan", "mamotan",
    }),
    "Spanish": frozenset({
        "que", "por", "porque", "siempre", "nunca", "nadie", "alguien", "eres",
        "estoy", "estas", "somos", "tengo", "tienes", "quiero", "quieres", "puedo",
        "puedes", "sabes", "siento", "corazon", "contigo", "conmigo", "aqui", "ahora",
        "hoy", "manana", "ayer", "tambien", "aunque", "mientras", "hasta", "desde",
        "hacia", "sobre", "nosotros", "usted", "ustedes", "llorar", "olvidar",
        "recordar", "noche", "cielo", "tiempo", "quieres", "quien", "donde", "cuando",
    }),
    "Italian": frozenset({
        "che", "non", "perche", "sempre", "mai", "tutto", "tutti", "niente", "nulla",
        "qualcosa", "sei", "sono", "siamo", "siete", "abbiamo", "voglio", "vuoi",
        "posso", "puoi", "sento", "cuore", "amore", "notte", "occhi", "parole",
        "adesso", "oggi", "domani", "ieri", "piu", "molto", "anche", "ancora",
        "mentre", "fino", "verso", "sopra", "sotto", "degli", "delle", "della",
        "dello", "nella", "sulla", "questo", "questa", "quello", "quella", "cosi",
        "vorrei", "sarei", "davvero", "insieme", "lontano", "vicino", "piangere",
        "sognare", "tornare", "vivere", "dimenticare", "ricordare", "bacio",
    }),
    "Portuguese": frozenset({
        "nao", "voce", "voces", "muito", "muita", "coracao", "saudade", "tambem",
        "ainda", "agora", "hoje", "amanha", "ontem", "tudo", "ninguem", "alguem",
        "estou", "estao", "tenho", "quero", "posso", "sinto", "comigo", "onde",
        "ate", "meu", "minha", "meus", "teu", "tua", "nosso", "nossa", "isso",
        "isto", "aquilo", "entao", "assim", "mais", "noite", "ceu", "olhos", "beijo",
        "chorar", "sonhar", "voltar", "esquecer", "lembrar", "paixao", "jeito",
    }),
    "French": frozenset({
        "nous", "vous", "elles", "quoi", "pour", "avec", "sans", "mais", "quand",
        "pourquoi", "toujours", "jamais", "tous", "toute", "toutes", "rien", "suis",
        "sommes", "etes", "sont", "avons", "avez", "veux", "veut", "peux", "peut",
        "sais", "coeur", "amour", "nuit", "jour", "yeux", "mains", "mots", "voix",
        "maintenant", "aujourd", "demain", "hier", "tres", "aussi", "encore",
        "pendant", "jusqu", "dans", "chez", "notre", "votre", "leur", "cette",
        "cela", "cest", "jai", "nest", "moi", "toi", "eux", "donc", "alors",
        "etre", "avoir", "pleurer", "rever", "chanter", "oublier", "danser",
    }),
    "Korean": frozenset({
        "sarang", "saranghae", "saranghaeyo", "neomu", "geudae", "naega", "neoreul",
        "neoui", "neoegen", "naneun", "nareul", "naui", "urineun", "geurae",
        "geureoke", "geureon", "geujeo", "geuttae", "ajik", "ajikdo", "jeongmal",
        "jinjja", "jigeum", "oneul", "naeil", "eoje", "sipeo", "sipeoyo", "molla",
        "arayo", "hajima", "gajima", "itjima", "gwaenchana", "mianhae", "gomawo",
        "nunmul", "gaseum", "maeum", "haru", "sesang", "gieok", "sigan", "yeongwonhi",
        "hamkke", "honja", "eodiseo", "eonje", "eotteoke", "nugu", "aniya", "geokjeong",
        "areumdaun", "neowa", "naegen", "neoege", "dasi", "bogo", "kkum", "byeol",
    }),
    "Japanese": frozenset({
        "kimi", "boku", "watashi", "anata", "kokoro", "daisuki", "aishiteru",
        "namida", "yume", "sora", "hoshi", "kaze", "yuki", "hikari", "yami", "yoru",
        "kyou", "ashita", "kinou", "itsumo", "itsuka", "zutto", "motto", "kitto",
        "dakedo", "dakara", "soshite", "doushite", "doko", "dare", "nani", "itsu",
        "arigatou", "gomen", "sayonara", "wasurenai", "wasureru", "shinjite",
        "mamoru", "tsuyoku", "yasashiku", "kanashii", "ureshii", "sabishii",
        "hitori", "futari", "minna", "sekai", "mirai", "jikan", "basho", "michi",
        "kotoba", "egao", "dakishimete", "hanasanai", "kono", "sono", "kore", "sore",
        "janai", "deshou", "datte", "nante", "hontou", "honto", "chotto", "sukoshi",
        "zenbu", "nanimo", "daremo", "suki",
    }),
    "Indonesian": frozenset({
        "kamu", "engkau", "dirimu", "diriku", "mereka", "yang", "tidak", "bukan",
        "jangan", "dengan", "untuk", "dari", "pada", "dalam", "sudah", "telah",
        "sedang", "masih", "belum", "pernah", "selalu", "selamanya", "tiada", "hanya",
        "tetapi", "namun", "karena", "kerana", "sebab", "kalau", "jika", "ketika",
        "saat", "waktu", "sampai", "hingga", "seperti", "bagai", "cinta", "kasih",
        "sayang", "rindu", "hati", "jiwa", "hidup", "malam", "siang", "dunia",
        "bintang", "matahari", "hujan", "angin", "mimpi", "kenangan", "airmata",
        "senyum", "pergi", "pulang", "datang", "tinggal", "hilang", "jatuh", "ingin",
        "bisa", "dapat", "harus", "mesti", "mengerti", "percaya", "lupa", "ingat",
        "indah", "bahagia", "sedih", "luka", "sepi", "sendiri", "bersama", "semua",
        "setiap", "mengapa", "kenapa", "bagaimana", "dimana", "kapan", "aku",
    }),
}

_LANG_MEDIUM: dict[str, frozenset[str]] = {
    "English": frozenset({
        "know", "just", "will", "like", "time", "heart", "love", "night", "world",
        "away", "again", "feel", "want", "need", "make", "take", "come", "back",
        "down", "only", "still", "into", "over", "here", "were", "she", "his",
        "her", "our", "out", "all", "are", "was", "for", "but", "not", "youll",
        "im", "its", "ill", "hes", "shes", "weve", "theyre", "didnt", "isnt", "aint",
    }),
    "Tagalog": frozenset({
        "ako", "pero", "ito", "iyon", "yun", "yung", "dito", "doon", "bukas",
        "wala", "wag", "sino", "ano", "anong", "muli", "lagi", "laging", "ibig",
        "alam", "ibang", "lahat", "din", "rin", "daw", "raw", "kaya", "gaya",
        "mula", "pasko", "gabi", "araw", "mundo", "langit", "luha", "ngiti",
    }),
    "Cebuano": frozenset({
        "mao", "kon", "kung", "dayon", "usab", "sab", "pud", "pod", "dughan",
        "kalipay", "kasakit", "ayaw", "salamat", "maayo", "lami", "gwapa", "gwapo",
        "damgo", "bati", "diri", "dira", "nato", "namo", "nila", "niya",
    }),
    "Kapampangan": frozenset({
        "ali", "ot", "bie", "aldo", "tula", "lungkut", "muli", "munta", "balu",
        "buri", "singsing", "sinta", "pusu", "tamu", "tamo", "ika", "iya", "ila",
        "atin", "ala", "malati", "caya", "cambe",
    }),
    "Ilocano": frozenset({
        "ti", "ayat", "met", "pay", "dita", "ita", "bigat", "idi", "lagip", "luak",
        "dika", "sino",
    }),
    "Hiligaynon": frozenset({
        "imo", "iya", "ila", "diri", "didto", "ara", "ina", "ini", "karon",
        "maayo", "kalipay", "damgo", "balay", "higugma",
    }),
    "Waray": frozenset({
        "diri", "diin", "dinhi", "didto", "higugma", "kasingkasing", "kalipay",
        "kasubo", "dughan", "akon", "namon", "naton",
    }),
    "Bikol": frozenset({
        "kan", "kun", "baga", "kundi", "diyan", "puso", "buhay", "luha",
    }),
    "Spanish": frozenset({
        "para", "con", "sin", "pero", "como", "todo", "todos", "nada", "algo",
        "esta", "soy", "amor", "vida", "alma", "alla", "mas", "muy", "entre",
        "ella", "ellos", "los", "las", "del", "una", "uno", "este", "ese", "esa",
        "beso", "besos", "sonar", "volver", "vivir", "morir", "querer", "amar",
        "sentir", "mirar", "hablar", "cantar", "bailar",
    }),
    "Italian": frozenset({
        "per", "con", "senza", "come", "quando", "dove", "vita", "anima", "cielo",
        "tempo", "mondo", "sole", "mare", "stella", "stelle", "mani", "voce",
        "qui", "qua", "ora", "lei", "lui", "noi", "voi", "loro", "mio", "mia",
        "tuo", "tua", "suo", "sua", "nostro", "vostro", "gli", "nel", "sul",
        "amare", "sentire", "guardare", "parlare", "cantare", "ballare", "morire",
    }),
    "Portuguese": frozenset({
        "sempre", "nunca", "sou", "esta", "tem", "sei", "contigo", "aqui", "ali",
        "mas", "porque", "quando", "como", "desde", "entre", "sobre", "ela", "ele",
        "eles", "elas", "seu", "sua", "esse", "essa", "este", "menos", "bem",
        "bom", "boa", "dia", "mar", "sol", "viver", "amar", "sentir", "olhar",
        "falar", "cantar", "coisa", "gente",
    }),
    "French": frozenset({
        "je", "tu", "il", "elle", "ils", "que", "qui", "comme", "tout", "personne",
        "vie", "ame", "ciel", "temps", "monde", "soleil", "mer", "ici", "plus",
        "vers", "sur", "sous", "mon", "ton", "son", "mes", "tes", "ses", "des",
        "les", "une", "aux", "cet", "ces", "pas", "lui", "faire", "dire", "aller",
        "voir", "savoir", "pouvoir", "vouloir", "venir", "aimer", "vivre",
    }),
    "Korean": frozenset({
        "neo", "neol", "nae", "uri", "ara", "wae", "mwo", "ani", "bame", "utgo",
        "ulgo", "nawa",
    }),
    "Japanese": frozenset({
        "ore", "atashi", "ame", "hana", "asa", "ima", "tabun", "mata", "toki",
        "koe", "kisu", "ano", "are", "kara", "made", "dake", "shika", "nara",
        "yori", "mitai", "youni", "kedo", "keredo",
    }),
    "Indonesian": frozenset({
        "kau", "kita", "kami", "dia", "tak", "akan", "cuma", "tapi", "bila",
        "mati", "pagi", "hari", "langit", "bulan", "tangis", "mau", "tahu",
        "sakit", "segala", "tiap", "siapa", "apa",
    }),
}

_MIXED_LABEL_MAP: dict[frozenset[str], str] = {
    frozenset({"Tagalog", "English"}): "Taglish",
    frozenset({"Cebuano", "English"}): "Bislish",
    frozenset({"Spanish", "English"}): "Spanglish",
}


def _detect_non_latin_script(raw_text: str) -> Optional[str]:
    if not raw_text:
        return None
    hangul = kana = hanzi = thai = cyrillic = 0
    for ch in raw_text:
        cp = ord(ch)
        if 0xAC00 <= cp <= 0xD7A3 or 0x1100 <= cp <= 0x11FF:
            hangul += 1
        elif 0x3040 <= cp <= 0x30FF:
            kana += 1
        elif 0x4E00 <= cp <= 0x9FFF:
            hanzi += 1
        elif 0x0E00 <= cp <= 0x0E7F:
            thai += 1
        elif 0x0400 <= cp <= 0x04FF:
            cyrillic += 1

    if hangul >= 12:
        return "Korean"
    if kana >= 10:
        return "Japanese"
    if hanzi >= 12:
        return "Chinese"
    if thai >= 12:
        return "Thai"
    if cyrillic >= 12:
        return "Russian"
    return None


def detect_midi_language(
    lyric_lines: Sequence[dict[str, Any]],
    lyric_blob: str,
    *,
    filename: str = "",
    markers: Sequence[tuple[int, str]] = (),
    raw_artist: str = "",
    raw_title: str = "",
) -> Optional[str]:
    """
    Detect song language from explicit cues, non-Latin scripts, and diagnostic lyric lexicons.
    Returns None when lyrics are too short or ambiguous (never guesses on <15 words without explicit tags).
    """
    # 1. Explicit language/regional cue in filename, markers, artist, or title.
    meta_parts = [filename, raw_artist, raw_title, *(m[1] for m in markers[:6])]
    meta_blob = " ".join(p for p in meta_parts if p)
    explicit_lang: Optional[str] = None
    for pat, label in _EXPLICIT_LANG_PATTERNS:
        if pat.search(meta_blob):
            explicit_lang = label
            break

    # 2. Native non-Latin Unicode script check.
    raw_lyrics = " ".join(str(ln.get("text") or "") for ln in lyric_lines)
    script_lang = _detect_non_latin_script(raw_lyrics)

    # 3. Latin-script lexicon scoring.
    words = lyric_blob.split() if lyric_blob else norm_words(raw_lyrics).split()
    total_words = len(words)

    if script_lang is not None:
        # Check if an English chorus/rap makes it bilingual (e.g., English / Korean).
        if total_words >= 12:
            en_strong = _LANG_STRONG["English"]
            en_distinct = {w for w in words if w in en_strong}
            if len(en_distinct) >= 5:
                return f"{script_lang} / English"
        return script_lang

    if total_words < 15:
        return explicit_lang

    scores: dict[str, float] = {}
    distinct_hits: dict[str, int] = {}
    for lang, strong_set in _LANG_STRONG.items():
        med_set = _LANG_MEDIUM[lang]
        score = 0.0
        seen_tokens: set[str] = set()
        for w in words:
            if w in strong_set:
                score += 2.5
                seen_tokens.add(w)
            elif w in med_set:
                score += 1.0
                seen_tokens.add(w)
        if score > 0.0:
            scores[lang] = score
            distinct_hits[lang] = len(seen_tokens)

    if not scores:
        return explicit_lang

    ranked = sorted(scores.items(), key=lambda item: (item[1], distinct_hits[item[0]]), reverse=True)
    primary_lang, primary_score = ranked[0]
    primary_distinct = distinct_hits[primary_lang]

    # Guard against noisy / low-signal matches.
    min_density = max(6.0, total_words * 0.16)
    if primary_score < min_density or primary_distinct < 3:
        return explicit_lang

    # If an explicit regional cue (e.g. "(Cebuano)") was present, honor it as primary.
    if explicit_lang is not None and explicit_lang != primary_lang:
        # Check whether the explicit language + detected top language form a mixed song.
        if primary_score >= max(10.0, total_words * 0.25) and primary_distinct >= 4:
            pair_key = frozenset({explicit_lang, primary_lang})
            return _MIXED_LABEL_MAP.get(pair_key, f"{explicit_lang} / {primary_lang}")
        return explicit_lang

    # Mixed-language check (require substantial secondary evidence so isolated loanwords don't flip it).
    if len(ranked) >= 2:
        secondary_lang, secondary_score = ranked[1]
        secondary_distinct = distinct_hits[secondary_lang]
        # Avoid false Romance-to-Romance or PH-to-Spanish mixes from shared roots unless secondary is strong.
        ratio_req = 0.28
        min_sec_distinct = 4
        if {primary_lang, secondary_lang} <= {"Spanish", "Italian", "Portuguese"}:
            ratio_req = 0.42
            min_sec_distinct = 6
        elif secondary_lang == "Spanish" and primary_lang in {
            "Tagalog", "Cebuano", "Kapampangan", "Ilocano", "Hiligaynon", "Waray", "Bikol"
        }:
            ratio_req = 0.36
            min_sec_distinct = 5

        if (
            secondary_score >= max(7.0, primary_score * ratio_req)
            and secondary_distinct >= min_sec_distinct
        ):
            pair_key = frozenset({primary_lang, secondary_lang})
            return _MIXED_LABEL_MAP.get(pair_key, f"{primary_lang} / {secondary_lang}")

    return primary_lang


# ---------------------------------------------------------------------------
# 3. High-Confidence Specialty Genre / Category Detection (Fill-Missing Only)
# ---------------------------------------------------------------------------

_CHILDRENS_META_RE = re.compile(
    r"\b(?:nursery\s+rhymes?|children'?s\s+songs?|kids?\s+songs?|lullab(?:y|ies)|"
    r"kiddie|barney|sesame\s+street|cocomelon)\b",
    re.IGNORECASE,
)
_CHRISTIAN_META_RE = re.compile(
    r"\b(?:gospel|maranatha\s+singers?|hillsong|planetshakers|bethel\s+music|"
    r"elevation\s+worship|don\s+moen|scott\s+wesley\s+brown|gary\s+valenciano\s+gospel|"
    r"praise\s*(?:&|and)\s*worship|christian\s+song|hymn)\b",
    re.IGNORECASE,
)
_CHRISTIAN_STRONG_WORDS = frozenset({
    "hallelujah", "alleluya", "jesus", "christ", "savior", "saviour", "almighty",
    "jehovah", "messiah", "redeemer", "hosanna", "calvary", "panginoon", "hesus",
    "kristong", "kristo", "diyos", "dios", "ginoo", "papuri", "sambahin", "banal",
})
_CHRISTIAN_SUPPORT_WORDS = frozenset({
    "lord", "god", "praise", "worship", "glory", "grace", "mercy", "holy",
    "blessed", "bless", "prayer", "pray", "faith", "spirit", "salvation", "throne",
    "amen", "righteous", "shepherd", "king", "heaven", "cross", "thy", "thou",
    "thee", "shield",
})
_CHRISTMAS_META_RE = re.compile(
    r"\b(?:christmas|xmas|pasko|pamasko|santa\s+claus|jingle\s+bells|silent\s+night|"
    r"noel|yule|simbang\s+gabi|noche\s+buena)\b",
    re.IGNORECASE,
)
_CHRISTMAS_LYRIC_WORDS = frozenset({
    "christmas", "pasko", "santa", "reindeer", "mistletoe", "sleigh", "jingle",
    "bethlehem", "noel", "yule", "krismas", "regalo", "belen", "parol",
})

_PH_REGIONAL_LANGUAGES = {
    "Cebuano",
    "Bislish",
    "Kapampangan",
    "Ilocano",
    "Hiligaynon",
    "Waray",
    "Bikol",
    "Chavacano",
    "Pangasinan",
}


def detect_midi_specialty_genre(
    lyric_blob: str,
    *,
    language: Optional[str] = None,
    filename: str = "",
    markers: Sequence[tuple[int, str]] = (),
    track_names: Mapping[int, str] = {},
    raw_artist: str = "",
    raw_title: str = "",
) -> Optional[str]:
    """
    Return a high-confidence specialty genre/category ONLY when evidence is unambiguous.
    Leaves mainstream Pop/Rock/R&B blank so dedicated metadata taggers handle them accurately.
    """
    meta_blob = " ".join(
        p for p in (filename, raw_artist, raw_title, *(m[1] for m in markers[:6])) if p
    )
    if _CHILDRENS_META_RE.search(meta_blob):
        return "Children's"

    if _CHRISTMAS_META_RE.search(meta_blob):
        return "Christmas"

    words = set(lyric_blob.split()) if lyric_blob else set()
    if len(words & _CHRISTMAS_LYRIC_WORDS) >= 2:
        return "Christmas"

    if _CHRISTIAN_META_RE.search(meta_blob):
        return "Christian"
    strong_ch = len(words & _CHRISTIAN_STRONG_WORDS)
    support_ch = len(words & _CHRISTIAN_SUPPORT_WORDS)
    if strong_ch >= 2 or (strong_ch >= 1 and support_ch >= 3) or support_ch >= 5:
        return "Christian"

    if any(_KUMYOUNG_RAP_RE.search(v) for v in track_names.values() if v):
        return "Rap"

    # Unambiguous Philippine language genres (safe even without external metadata lookup).
    if language:
        parts = {p.strip() for p in language.split("/")}
        if parts & _PH_REGIONAL_LANGUAGES:
            if "Cebuano" in parts or "Bislish" in parts:
                return "Visayan"
            if "Kapampangan" in parts:
                return "Kapampangan"
            if "Ilocano" in parts:
                return "Ilocano"
            if "Hiligaynon" in parts:
                return "Hiligaynon"
            return "OPM"
        if language in ("Tagalog", "Taglish"):
            return "OPM"

    return None


def analyze_midi_semantics(
    markers: Sequence[tuple[int, str]],
    track_names: Mapping[int, str],
    *,
    filename: str = "",
    raw_artist: str = "",
    raw_title: str = "",
    lyric_lines: Sequence[dict[str, Any]] = (),
    lyric_blob: str = "",
    smf_key_sig: Optional[tuple[int, int]] = None,
) -> dict[str, Optional[str]]:
    """Run all reliable non-AI MIDI semantic extractors in one pass (<1 ms)."""
    key_name, key_mode, vocal_gender = extract_midi_key_and_gender(track_names, smf_key_sig)
    language = detect_midi_language(
        lyric_lines,
        lyric_blob,
        filename=filename,
        markers=markers,
        raw_artist=raw_artist,
        raw_title=raw_title,
    )
    genre = detect_midi_specialty_genre(
        lyric_blob,
        language=language,
        filename=filename,
        markers=markers,
        track_names=track_names,
        raw_artist=raw_artist,
        raw_title=raw_title,
    )
    return {
        "language": language,
        "detected_key": key_name,
        "detected_key_mode": key_mode,
        "detected_vocal_gender": vocal_gender,
        "detected_genre": genre,
    }