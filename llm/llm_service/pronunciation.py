"""Add Mandarin pronunciation hints to validated spoken lines."""
import re
from functools import lru_cache

from pypinyin import Style, pinyin

PINYIN = re.compile(r"[a-züê]+[1-5]")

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
    + rf"|(?P<rows>一行行?)(?=字|文字|代码|诗句|数据|脚印)"
    + rf"|一行行(?:{_CLAUSE_END}|(?=\s+行行行{_CLAUSE_END}))"
)
_TRIPLE_HANG_XING = re.compile(rf"(?:^|[{_CLAUSE_BREAKS}]|\s)(?P<phrase>行行行){_CLAUSE_END}")
_XING_ALIAS = "刑"


def _hang_xing_readings(text):
    readings = {}
    contexts = list(_HANG_XING_CONTEXT.finditer(text))
    for match in contexts:
        phrase = match.group()
        if match.lastgroup == "rows":
            pattern = (HANG,) * phrase.count("行")
        elif match.lastgroup == "condition":
            pattern = (XING,)
        else:
            pattern = _HANG_XING_PHRASES.get(phrase, (HANG, XING))
        offsets = (match.start() + offset for offset, char in enumerate(phrase) if char == "行")
        readings.update(zip(offsets, pattern, strict=True))
    # In isolation, 行行行 can also mean an emphatic “OK”.
    if any(match.lastgroup not in ("rows", "condition") for match in contexts):
        for match in _TRIPLE_HANG_XING.finditer(text):
            start = match.start("phrase")
            if start not in readings:
                readings.update({start: HANG, start + 1: HANG, start + 2: XING})
    return readings


def _readings(text):
    # One row per Unicode code point, even in lines with emoji, Latin text or punctuation.
    return pinyin(text, style=Style.TONE3, heteronym=True, neutral_tone_with_five=True, errors=list)


@lru_cache(maxsize=4096)
def _character_readings(character):
    return frozenset(_readings(character)[0])


def annotate_sentence(text: str) -> dict:
    contextual = _readings(text)
    if len(contextual) != len(text):
        return {}

    surnames = {match.start(): SURNAME_READINGS[match.group()] for match in SURNAME_CONTEXT.finditer(text)}
    hang_xing = _hang_xing_readings(text)
    pronunciations = []
    spoken = list(text)
    for index, (character, readings) in enumerate(zip(text, contextual)):
        # A phrase match supplies one reading. An isolated polyphone keeps all
        # dictionary readings, so its first entry alone is not enough evidence.
        reading = hang_xing.get(index)
        if reading is None:
            reading = readings[0] if len(readings) == 1 else surnames.get(index)
        if reading is None or not PINYIN.fullmatch(reading):
            continue
        choices = _character_readings(character)
        if len(choices) <= 1 or reading not in choices:
            continue
        pronunciations.append({"index": index, "character": character, "pinyin": reading})
        alias = _XING_ALIAS if index in hang_xing and reading == XING else None
        spoken[index] = alias or SPOKEN_ALIASES.get((character, reading), character)

    result = {"pronunciations": pronunciations} if pronunciations else {}
    spoken_text = "".join(spoken)
    if spoken_text != text:
        result["spoken_text"] = spoken_text
    return result
