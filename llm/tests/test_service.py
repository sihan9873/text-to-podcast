import json
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from llm_service.app import AnnotateRequest, GenerateRequest, MODEL_ID, QwenGenerator, Role, ServiceError, create_app, generation_messages, parse_script
from llm_service.pronunciation import SPOKEN_ALIASES, _character_readings, annotate_sentence


class ServiceTests(unittest.TestCase):
    def test_import_does_not_import_models(self):
        subprocess.run([sys.executable, "-c", "import sys; from llm_service.app import app; assert 'torch' not in sys.modules; assert 'transformers' not in sys.modules"], check=True)

    def test_unavailable_model_never_downloads(self):
        with patch.dict(os.environ, {"LLM_MODEL_PATH": "/tmp/nonexistent-podcast-llm-model"}):
            engine = QwenGenerator()
        self.assertFalse(engine.info()["installed"])
        self.assertIsNone(engine.model)
        with self.assertRaises(ServiceError) as caught:
            engine._load()
        self.assertEqual(caught.exception.code, "model_unavailable")

    def test_script_parser_rejects_incomplete_or_wrong_roles(self):
        roles = [Role(role_key="a", name="A"), Role(role_key="b", name="B")]
        script = {"title": "早餐", "summary": "早餐介绍", "sentences": [
            {"role_key": "a", "text": "你好"}, {"role_key": "b", "text": "早上好"}]}
        self.assertEqual(parse_script("```json\n" + json.dumps(script) + "\n```", roles), script)
        partial = {**script, "sentences": script["sentences"][:1]}
        self.assertEqual(parse_script(json.dumps(partial), roles, require_all_roles=False), partial)
        for value in (json.dumps(script)[:-2], "前言" + json.dumps(script),
                      json.dumps(partial),
                      json.dumps({**script, "unexpected": 1})):
            with self.assertRaises(ServiceError):
                parse_script(value, roles)

    def test_busy_engine(self):
        engine = QwenGenerator()
        engine.lock.acquire()
        try:
            with self.assertRaises(ServiceError) as caught:
                engine.generate(None)
            self.assertEqual(caught.exception.code, "engine_busy")
        finally:
            engine.lock.release()

    def test_prompt_separates_role_metadata_from_sentence_schema(self):
        request = GenerateRequest(model_id=MODEL_ID, source_text="Transformer 使用多头注意力。",
            roles=[{"role_key": "role_1", "name": "主持人", "description": "本地语音"}], system_prompt="根据素材创作")
        messages = generation_messages(request)
        self.assertEqual([m["role"] for m in messages], ["system", "user"])
        self.assertIn('role_1', messages[-1]["content"])
        self.assertIn(request.source_text, messages[-1]["content"])
        self.assertNotIn('"name":', messages[-1]["content"])
        self.assertNotIn("活动免费", "".join(m["content"] for m in messages))

    def test_role_metadata_is_not_accepted_as_spoken_text(self):
        raw = json.dumps({"title": "标题", "summary": "摘要", "sentences": [
            {"role_key": "role_1", "name": "主持人", "description": "本地语音"}]})
        with self.assertRaises(ServiceError) as caught:
            parse_script(raw, [Role(role_key="role_1", name="主持人")])
        self.assertEqual(caught.exception.code, "invalid_response")
        self.assertIn("text", caught.exception.message)

    def test_invalid_request(self):
        for source in (" ", "a" * 5001):
            with self.assertRaises(ValueError):
                GenerateRequest(model_id=MODEL_ID, source_text=source, roles=[{"role_key": "a", "name": "A"}], system_prompt="脚本")

    def test_generated_lines_receive_contextual_pronunciation_hints(self):
        text = "😀AI 银行行长行走，单老师单独听音乐，重庆很重。"
        ambiguous = "ABC，行。𠮷"
        script = {"title": "标题", "summary": "摘要", "sentences": [
            {"role_key": "host", "text": text}, {"role_key": "host", "text": ambiguous},
        ]}
        generated = {"model_id": MODEL_ID, "simulated": False, "script": script}
        app = create_app(SimpleNamespace(generate=lambda _request: generated))
        endpoint = next(route.endpoint for route in app.routes if route.path == "/v1/scripts/generate")
        request = GenerateRequest(model_id=MODEL_ID, source_text="写一段播客", system_prompt="脚本",
                                  roles=[{"role_key": "host", "name": "主持人"}])

        first, second = endpoint(request)["script"]["sentences"]

        self.assertEqual(first["text"], text)
        self.assertEqual(first["spoken_text"], "😀AI 银航航掌行走，善老师单独听音岳，崇庆很重。")
        actual = [(item["index"], item["character"], item["pinyin"]) for item in first["pronunciations"]]
        self.assertEqual(actual, [(5, "行", "hang2"), (6, "行", "hang2"), (7, "长", "zhang3"),
                                  (8, "行", "xing2"), (11, "单", "shan4"), (14, "单", "dan1"),
                                  (18, "乐", "yue4"), (20, "重", "chong2"), (23, "重", "zhong4")])
        self.assertEqual(second, {"role_key": "host", "text": ambiguous})

    def test_spoken_aliases_have_the_target_syllable_and_tone(self):
        for (_, reading), alias in SPOKEN_ALIASES.items():
            with self.subTest(alias=alias):
                self.assertEqual(_character_readings(alias), {reading})

    def test_surname_rules_respect_ordinary_words_and_compound_surnames(self):
        text = "社区医生与园区主任，复姓单于，另一位姓区。"
        self.assertEqual(annotate_sentence(text)["spoken_text"], "社区医生与园区主任，复姓蝉于，另一位姓欧。")

    def test_verbatim_tongue_twister_differentiates_consecutive_readings(self):
        text = "人要是行，干一行行一行，一行行行行行；要是不行，干一行不行一行，一行不行行行不行。"
        separated = "一行行，行行行干哪行都行。"
        rows = "地上一行行脚印，一行人走了。"
        endpoint = next(route.endpoint for route in create_app().routes if route.path == "/v1/pronunciations/annotate")
        compact_result, separated_result, repeated_rows, uncertain = endpoint(
            AnnotateRequest(texts=[text, separated, rows, "行行行！"])
        )["sentences"]

        self.assertEqual(compact_result["spoken_text"], "人要是刑，干一航刑一航，一航刑航航刑；要是不刑，干一航不刑一航，一航不刑航航不刑。")
        self.assertEqual(separated_result["spoken_text"], "一航刑，航航刑干哪航都刑。")
        self.assertEqual(repeated_rows["spoken_text"], "地上一航航脚印，一航人走了。")
        self.assertNotIn("spoken_text", uncertain)
        for mark in compact_result["pronunciations"]:
            if mark["character"] == "行":
                index = mark["index"]
                self.assertEqual(text[index], "行")
                self.assertEqual(_character_readings(compact_result["spoken_text"][index]), {mark["pinyin"]})

    def test_annotation_endpoint_resolves_readings_in_different_contexts(self):
        cases = [
            ("😀请传话给传记作者，别把这事传出去。", "传", ["chuan2", "zhuan4", "chuan2"],
             "😀请传话给篆记作者，别把这事传出去。"),
            ("这片空地可以种菜，村里留下的种也够用。", "种", ["zhong4", "zhong3"], None),
            ("她背着书包，背上沾了灰。", "背", ["bei1", "bei4"], None),
            ("她把书还给了他，他还在等车。", "还", ["huan2", "hai2"], "她把书环给了他，他还在等车。"),
            ("A同学系好鞋带后赶去数学系。", "系", ["ji4", "xi4"], "A同学计好鞋带后赶去数学系。"),
            ("老乡把门锁上了，事情了结了。", "了", ["le5", "liao3", "le5"], None),
        ]
        texts = [text for text, *_ in cases] + ["😀API 42，行。", "😀我和他明天见。"]
        endpoint = next(route.endpoint for route in create_app().routes if route.path == "/v1/pronunciations/annotate")
        results = endpoint(AnnotateRequest(texts=texts))["sentences"]
        for (text, character, expected, spoken_text), result in zip(cases, results[:len(cases)], strict=True):
            with self.subTest(text=text):
                marks = result["pronunciations"]
                self.assertEqual([mark["pinyin"] for mark in marks if mark["character"] == character], expected)
                self.assertEqual(result.get("spoken_text"), spoken_text)
                self.assertEqual([mark["index"] for mark in marks], sorted({mark["index"] for mark in marks}))
                for mark in marks:
                    self.assertEqual(text[mark["index"]], mark["character"])
        self.assertEqual(results[-2], {})
        self.assertNotIn("他", {mark["character"] for mark in results[-1]["pronunciations"]})


if __name__ == "__main__":
    unittest.main()


class MultiModelTests(unittest.TestCase):
    def test_large_model_request_and_sharded_installation(self):
        import tempfile
        from llm_service.app import LARGE_MODEL_ID
        request = GenerateRequest(model_id=LARGE_MODEL_ID, source_text="写一期科学播客", roles=[{"role_key": "a", "name": "A"}], system_prompt="脚本")
        self.assertEqual(request.model_id, LARGE_MODEL_ID)
        with tempfile.TemporaryDirectory() as folder:
            with patch.dict(os.environ, {"LLM_4B_MODEL_PATH": folder}):
                engine = QwenGenerator(LARGE_MODEL_ID)
            for name in ("config.json", "tokenizer.json", "tokenizer_config.json", "model-00001-of-00002.safetensors"):
                (Path(folder) / name).write_text("{}")
            (Path(folder) / "model.safetensors.index.json").write_text(json.dumps({"weight_map": {"a": "model-00001-of-00002.safetensors", "b": "model-00002-of-00002.safetensors"}}))
            self.assertFalse(engine.info()["installed"])
            (Path(folder) / "model-00002-of-00002.safetensors").write_text("weights")
            self.assertTrue(engine.info()["installed"])
            self.assertEqual(engine.info()["model_id"], LARGE_MODEL_ID)
