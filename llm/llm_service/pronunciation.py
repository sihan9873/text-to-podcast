"""Add Mandarin pronunciation hints to validated spoken lines."""
import re
from functools import lru_cache

from g2pM import G2pM
from pypinyin import Style, load_phrases_dict, pinyin
from pypinyin.constants import PHRASES_DICT, RE_HANS
from pypinyin.contrib.tone_convert import to_tone3
from pypinyin.core import Pinyin
from pypinyin.seg.simpleseg import simple_seg
from pypinyin_dict.phrase_pinyin_data import large_pinyin
from pypinyin_dict.pinyin_data import ktghz2013, kxhc1983

PINYIN = re.compile(r"[a-züê]+[1-5]")
_SENTENCE_PART = re.compile(r"[^。！？!?；;\n]+")

# Keep the original phrase boundaries as well as the readings. Adding a word
# can otherwise hide a known word across a boundary, as in 给 / 传记 / 作者.
_BASE_PHRASES = frozenset(PHRASES_DICT)
_BASE_MAX_WORD_LENGTH = max(map(len, _BASE_PHRASES), default=1)
load_phrases_dict(large_pinyin.phrases_dict | PHRASES_DICT)


def _base_words(part):
    start = 0
    while start < len(part):
        end = min(start + _BASE_MAX_WORD_LENGTH, len(part))
        while end > start + 1 and part[start:end] not in _BASE_PHRASES:
            end -= 1
        yield part[start:end]
        start = end


class _BasePinyin(Pinyin):
    def pre_seg(self, text, **kwargs):
        return [word for part in simple_seg(text)
                for word in (_base_words(part) if RE_HANS.fullmatch(part) else [part])]


_base_pinyin = _BasePinyin().pinyin

# Common single-reading homophones with the same syllable and tone. Keep this
# list explicit because a substitution also changes the TTS model's word context.
SPOKEN_ALIASES = {
    ("行", "hang2"): "航",
    ("重", "chong2"): "崇",
    ("长", "zhang3"): "掌",
    ("乐", "yue4"): "岳",
    ("还", "huan2"): "环",
    ("觉", "jiao4"): "叫",
    ("弹", "tan2"): "谈",
    ("角", "jue2"): "决",
    ("调", "tiao2"): "条",
    ("将", "jiang4"): "酱",
    ("泊", "bo2"): "铂",
    ("强", "jiang4"): "犟",
    ("单", "chan2"): "蝉",
    ("单", "shan4"): "善",
    ("解", "xie4"): "谢",
    ("区", "ou1"): "欧",
    ("仇", "qiu2"): "裘",
    ("曾", "zeng1"): "憎",
    ("传", "zhuan4"): "篆",
    ("供", "gong4"): "贡",
    ("便", "pian2"): "骈",
    ("塞", "sai4"): "赛",
    ("屏", "bing3"): "秉",
    ("扁", "pian1"): "篇",
    ("拓", "ta4"): "榻",
    ("系", "ji4"): "计",
    ("藏", "zang4"): "葬",
    ("薄", "bao2"): "雹",
    ("钻", "zuan4"): "攥",
    ("降", "xiang2"): "详",
    ("露", "lou4"): "陋",
}

SURNAME_READINGS = {"单": "shan4", "解": "xie4", "区": "ou1", "仇": "qiu2", "曾": "zeng1"}
_SURNAMES = "".join(SURNAME_READINGS)
# 区 before a title can be administrative, as in 园区主任. Require 姓 there.
_TITLED_SURNAMES = "".join(surname for surname in SURNAME_READINGS if surname != "区")
SURNAME_CONTEXT = re.compile(
    rf"(?<=姓)[{_SURNAMES}]|[{_TITLED_SURNAMES}](?=老师|先生|女士|医生|教授|主任|同学)"
)

# These phrases distinguish 行业 (háng) from 可行 (xíng) even when the
# two readings are adjacent. Match longer phrases first and keep offsets.
HANG, XING = "hang2", "xing2"
_HANG_XING_PHRASES = {
    "行行行干哪行都行": (HANG, HANG, XING, HANG, XING),
    "干一行不行一行": (HANG, XING, HANG),
    "干一行行一行": (HANG, XING, HANG),
    "一行不行行行不行": (HANG, XING, HANG, HANG, XING),
    "一行行行行行": (HANG, XING, HANG, HANG, XING),
    "哪行都不行": (HANG, XING),
    "哪行都行": (HANG, XING),
    "行行不行": (HANG, HANG, XING),
    "行行出状元": (HANG, HANG),
    "一行不行": (HANG, XING),
    "干一行": (HANG,),
    "爱一行": (HANG,),
    "不行一行": (XING, HANG),
    "行一行": (XING, HANG),
}
_CLAUSE_BREAKS = "，。！？；、,.!?;：:"
_CLAUSE_END = rf"(?=\s*(?:[{_CLAUSE_BREAKS}]|$))"
_HANG_XING_CONTEXT = re.compile(
    "|".join(sorted(_HANG_XING_PHRASES, key=len, reverse=True))
    + rf"|(?P<condition>要是不?行){_CLAUSE_END}"
    + rf"|(?P<rows>[一两几数]行行?)(?=人|字|文字|代码|诗句|数据|脚印)"
    + rf"|(?P<row_count>[两三四五六七八九十几数]行){_CLAUSE_END}"
    + rf"|一行行(?:{_CLAUSE_END}|(?=\s+行行行{_CLAUSE_END}))"
)
_TRIPLE_HANG_XING = re.compile(rf"(?:^|[{_CLAUSE_BREAKS}]|\s)(?P<phrase>行行行){_CLAUSE_END}")
_XING_ALIAS = "刑"
_ADJECTIVES = {"长": "chang2", "重": "zhong4", "薄": "bao2", "空": "kong1"}
_DEGREE_CONTEXT = re.compile(
    rf"(?<=[很更太最挺真])[{''.join(_ADJECTIVES)}]"
    rf"(?=了|的|啊|呢|呀|吧|些|一点|很多|不少|{_CLAUSE_END})"
)


def _hang_xing_readings(text):
    readings = {}
    contexts = list(_HANG_XING_CONTEXT.finditer(text))
    for match in contexts:
        phrase = match.group()
        if match.lastgroup in ("rows", "row_count"):
            pattern = (HANG,) * phrase.count("行")
        elif match.lastgroup == "condition":
            pattern = (XING,)
        else:
            pattern = _HANG_XING_PHRASES.get(phrase, (HANG, XING))
        offsets = (match.start() + offset for offset, char in enumerate(phrase) if char == "行")
        readings.update(zip(offsets, pattern, strict=True))
    # In isolation, 行行行 can also mean an emphatic “OK”.
    if any(match.lastgroup not in ("rows", "row_count", "condition") for match in contexts):
        for match in _TRIPLE_HANG_XING.finditer(text):
            start = match.start("phrase")
            if start not in readings:
                readings.update({start: HANG, start + 1: HANG, start + 2: XING})
    return readings


def _readings(text, convert=pinyin):
    # One row per Unicode code point, even in lines with emoji, Latin text or punctuation.
    return convert(text, style=Style.TONE3, heteronym=True, neutral_tone_with_five=True, errors=list)


@lru_cache(maxsize=4096)
def _character_readings(character):
    return frozenset(reading for reading in _readings(character)[0] if PINYIN.fullmatch(reading))


@lru_cache(maxsize=4096)
def _standard_readings(character):
    codepoint = ord(character)
    readings = ktghz2013.pinyin_dict.get(codepoint) or kxhc1983.pinyin_dict.get(codepoint)
    if readings is None:
        return _character_readings(character)
    return frozenset(to_tone3(reading, neutral_tone_with_five=True) for reading in readings.split(","))


@lru_cache(maxsize=1)
def _contextual_model():
    return G2pM()


def _infer_readings(text, unresolved):
    for part in _SENTENCE_PART.finditer(text):
        start, end = part.span()
        if not any(index in unresolved for index in range(start, end)):
            continue
        context = part.group()
        # A lone or repeated character has no Han text to disambiguate it.
        if len({char for char in context if RE_HANS.fullmatch(char)}) < 2:
            continue
        readings = _contextual_model()(context, char_split=True)
        if len(readings) != len(context):
            continue
        for index, reading in enumerate(readings, start):
            reading = reading.replace("u:", "v")
            if reading in unresolved.get(index, ()):
                yield index, reading


def annotate_sentence(text: str) -> dict:
    base = _readings(text, _base_pinyin)
    extended = _readings(text)
    if len(base) != len(text) or len(extended) != len(text):
        return {}

    surnames = {match.start(): SURNAME_READINGS[match.group()] for match in SURNAME_CONTEXT.finditer(text)}
    adjectives = {match.start(): _ADJECTIVES[match.group()] for match in _DEGREE_CONTEXT.finditer(text)}
    hang_xing = _hang_xing_readings(text)
    resolved, unresolved = {}, {}
    for index, character in enumerate(text):
        choices = _standard_readings(character)
        if len(choices) <= 1:
            continue
        # A phrase match supplies one reading. The order of a character's
        # dictionary entries does not tell us how it is read in this sentence.
        reading = next((value for value in (
            hang_xing.get(index),
            base[index][0] if len(base[index]) == 1 else None,
            extended[index][0] if len(extended[index]) == 1 else None,
            surnames.get(index),
            adjectives.get(index),
        ) if value in choices), None)
        if reading is not None:
            resolved[index] = reading
        else:
            unresolved[index] = choices

    inferred = dict(_infer_readings(text, unresolved)) if unresolved else {}
    pronunciations = []
    spoken = list(text)
    for index, reading in sorted((resolved | inferred).items()):
        character = text[index]
        pronunciations.append({"index": index, "character": character, "pinyin": reading})
        if index in resolved:
            alias = _XING_ALIAS if index in hang_xing and reading == XING else None
            spoken[index] = alias or SPOKEN_ALIASES.get((character, reading), character)

    result = {"pronunciations": pronunciations} if pronunciations else {}
    spoken_text = "".join(spoken)
    if spoken_text != text:
        result["spoken_text"] = spoken_text
    return result
