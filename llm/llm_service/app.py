"""本地 Qwen 脚本生成 API；启动和健康检查不导入模型 SDK。"""
import json
import logging
import os
from pathlib import Path
import re
import threading
from typing import Literal

from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

ROOT = Path(__file__).resolve().parents[1]
MODEL_ID = "Qwen/Qwen2.5-0.5B-Instruct"
LARGE_MODEL_ID = "Qwen/Qwen3-4B-Instruct-2507"
MODEL_IDS = (MODEL_ID, LARGE_MODEL_ID)
logger = logging.getLogger(__name__)


class ServiceError(Exception):
    def __init__(self, code, message, status=503):
        self.code, self.message, self.status = code, message, status


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Role(Input):
    role_key: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_]+$")
    name: str = Field(min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=2000)


class GenerateRequest(Input):
    model_id: Literal[MODEL_ID, LARGE_MODEL_ID]
    source_text: str = Field(min_length=1, max_length=5000)
    roles: list[Role] = Field(min_length=1, max_length=8)
    system_prompt: str = Field(min_length=1, max_length=4000)
    max_new_tokens: int = Field(default=1536, ge=128, le=2048)
    require_all_roles: bool = True

    @field_validator("source_text", "system_prompt")
    @classmethod
    def nonblank(cls, value):
        if not value.strip():
            raise ValueError("文本不能为空白")
        return value

    @field_validator("roles")
    @classmethod
    def unique_roles(cls, roles):
        if len({r.role_key for r in roles}) != len(roles):
            raise ValueError("角色标识不能重复")
        return roles


class Sentence(Input):
    role_key: str
    text: str = Field(min_length=1, max_length=1000)


class Script(Input):
    title: str = Field(min_length=1, max_length=100)
    summary: str
    sentences: list[Sentence] = Field(min_length=1, max_length=200)


def parse_script(text, roles, require_all_roles=True):
    text = text.strip()
    # 允许模型包裹一层 Markdown；不截取子串或修补损坏/截断的 JSON。
    match = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", text, re.DOTALL)
    if match:
        text = match[1]
    try:
        script = Script.model_validate_json(text)
        actual = {s.role_key for s in script.sentences}
        allowed = {r.role_key for r in roles}
        if (not script.title.strip() or any(not s.text.strip() for s in script.sentences)
                or not actual or not actual <= allowed or (require_all_roles and actual != allowed)
                or sum(len(s.text) for s in script.sentences) > 5000):
            raise ValueError("invalid roles or text")
        return script.model_dump()
    except ValidationError as exc:
        errors = exc.errors(include_input=False, include_url=False)
        logger.warning("LLM script validation failed: %s", errors)
        missing_text = any(item["type"] == "missing" and item["loc"][-1] == "text" for item in errors)
        message = "模型输出的台词缺少 text 正文字段，请重新生成。" if missing_text else "模型输出的 JSON 字段不符合脚本格式，请重新生成。"
        raise ServiceError("invalid_response", message, 502) from exc
    except ValueError as exc:
        logger.warning("LLM script roles or content validation failed")
        raise ServiceError("invalid_response", "模型输出不符合脚本格式、角色或长度约束，请调整描述后重新提交。", 502) from exc


def _extract_all_json_objects(text: str) -> list[str]:
    objects: list[str] = []
    idx = 0
    n = len(text)
    while idx < n:
        start = text.find("{", idx)
        if start == -1:
            break
        depth = 0
        in_str = False
        escaped = False
        end = -1
        for pos in range(start, n):
            ch = text[pos]
            if in_str:
                if escaped:
                    escaped = False
                elif ch == "\\":
                    escaped = True
                elif ch == '"':
                    in_str = False
            else:
                if ch == '"':
                    in_str = True
                elif ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                    if depth == 0:
                        end = pos
                        break
        if end == -1:
            break
        objects.append(text[start:end + 1])
        idx = end + 1
    return objects


def _extract_json_object(text: str) -> str | None:
    objs = _extract_all_json_objects(text)
    return objs[0] if objs else None


def _recover_model_output(raw_text: str, roles: list[Role], require_all_roles: bool = True) -> dict | None:
    """Safely normalize minor small-model JSON formatting drift without fabricating content."""
    candidate = raw_text.strip()
    match = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", candidate, re.DOTALL)
    if match:
        candidate = match[1].strip()
    extracted_list = _extract_all_json_objects(candidate)
    if not extracted_list:
        return None

    parsed_dicts: list[dict] = []
    for chunk in extracted_list:
        cleaned = re.sub(r",\s*([}\]])", r"\1", chunk)
        try:
            obj = json.loads(cleaned)
        except ValueError:
            continue
        if isinstance(obj, dict):
            parsed_dicts.append(obj)
    if not parsed_dicts:
        return None

    allowed = {r.role_key for r in roles}
    name_counts = {name: sum(r.name == name for r in roles) for name in {r.name for r in roles}}
    aliases = {r.name: r.role_key for r in roles if name_counts[r.name] == 1}
    default_role = roles[0].role_key

    def _normalize_items(items: list) -> list[dict[str, str]]:
        out: list[dict[str, str]] = []
        for idx, item in enumerate(items):
            if isinstance(item, dict):
                text_val = item.get("text")
                if not isinstance(text_val, str) or not text_val.strip():
                    text_val = item.get("content") if isinstance(item.get("content"), str) else ""
                text_val = text_val.strip()
                if not text_val:
                    continue
                rk = item.get("role_key")
                if not isinstance(rk, str) or rk not in allowed:
                    if isinstance(rk, str) and rk in aliases:
                        rk = aliases[rk]
                    elif isinstance(item.get("speaker"), str) and item["speaker"] in aliases:
                        rk = aliases[item["speaker"]]
                    elif len(roles) == 1:
                        rk = default_role
                    else:
                        rk = roles[idx % len(roles)].role_key
                out.append({"role_key": rk, "text": text_val[:1000]})
            elif isinstance(item, str) and item.strip():
                out.append({
                    "role_key": roles[idx % len(roles)].role_key,
                    "text": item.strip()[:1000],
                })
        return out

    data = parsed_dicts[0]
    normalized_sentences: list[dict[str, str]] = []
    had_non_empty_raw_sentences = False

    # 1. Inspect every extracted JSON object for a sentences/dialogue/lines/script array.
    for obj in parsed_dicts:
        for list_key in ("sentences", "dialogue", "lines", "script"):
            raw_list = obj.get(list_key)
            if isinstance(raw_list, list) and raw_list:
                if list_key == "sentences":
                    had_non_empty_raw_sentences = True
                extracted_items = _normalize_items(raw_list)
                if extracted_items:
                    if not normalized_sentences:
                        data = obj
                    normalized_sentences.extend(extracted_items)
                    break

    # 2. Handle NDJSON / concatenated bare sentence objects without a wrapper array.
    if not normalized_sentences and not had_non_empty_raw_sentences:
        bare = _normalize_items([obj for obj in parsed_dicts if "sentences" not in obj and ("text" in obj or "content" in obj)])
        if bare:
            normalized_sentences = bare

    # 3. For memory/planning or non-all-roles section drafts with omitted/empty sentences,
    #    salvage generated text placed under auxiliary fields (never when sentences had invalid metadata).
    allow_aux_salvage = (not require_all_roles) or (len(roles) == 1 and roles[0].role_key == "memory")
    if not normalized_sentences and not had_non_empty_raw_sentences and allow_aux_salvage:
        for obj in parsed_dicts:
            for alt_key in ("transcript", "dialogue", "script", "memory", "outline", "points", "notes", "content", "summary"):
                alt = obj.get(alt_key)
                if isinstance(alt, str) and alt.strip():
                    parts = [p.strip() for p in re.findall(r"[^。！？!?\n]+[。！？!?]?", alt.strip()) if p.strip()]
                    if not parts:
                        parts = [alt.strip()]
                    for p_idx, part in enumerate(parts):
                        normalized_sentences.append({
                            "role_key": default_role if len(roles) == 1 else roles[p_idx % len(roles)].role_key,
                            "text": part[:1000],
                        })
                    data = obj
                    break
                if isinstance(alt, list):
                    joined = "；".join(str(x).strip() for x in alt if str(x).strip())
                    if joined:
                        normalized_sentences.append({"role_key": default_role, "text": joined[:1000]})
                        data = obj
                        break
            if normalized_sentences:
                break

    if not normalized_sentences:
        return None

    # Enforce 5000-char total limit cleanly without overflowing downstream validators.
    bounded: list[dict[str, str]] = []
    total_chars = 0
    for item in normalized_sentences:
        remaining = 5000 - total_chars
        if remaining <= 0:
            break
        txt = item["text"][:remaining].strip()
        if txt:
            bounded.append({"role_key": item["role_key"], "text": txt})
            total_chars += len(txt)

    if not bounded:
        return None

    title = data.get("title")
    title = title.strip()[:100] if isinstance(title, str) and title.strip() else bounded[0]["text"][:40]
    summary = data.get("summary")
    summary = summary.strip() if isinstance(summary, str) else ""

    normalized = {"title": title, "summary": summary, "sentences": bounded}
    try:
        return parse_script(json.dumps(normalized, ensure_ascii=False), roles, require_all_roles)
    except ServiceError:
        return None


def generation_messages(request):
    # Small instruction models otherwise copy role metadata into sentences.
    # Use the actual role keys in the schema, without adding example story facts.
    role_notes = [f"{r.role_key}：{r.description or '播客角色'}" for r in request.roles]
    return [
        {"role": "system", "content": request.system_prompt.replace('"role_key":"角色标识"', '"role_key":' + json.dumps(request.roles[0].role_key)) + "\n每条 sentences 只能包含 role_key 和 text，text 必须是真正可朗读的台词。不要把角色的 name、description 放进 sentences。标题与摘要必须针对本次素材创作，不得照抄格式说明。"},
        {"role": "user", "content": "角色分工（冒号前是唯一可用的 role_key）：\n" + "\n".join(role_notes) + "\n\n本次素材：\n" + request.source_text + "\n\n根据上述素材编写播客台词，只输出完整 JSON。role_key 必须从以下值选择：" + ", ".join(r.role_key for r in request.roles)},
    ]


class QwenGenerator:
    def __init__(self, model_id=MODEL_ID):
        self.model_id = model_id
        self.model_path = Path(os.environ.get("LLM_MODEL_PATH" if model_id == MODEL_ID else "LLM_4B_MODEL_PATH", str(ROOT / "models" / model_id.split("/")[-1]))).expanduser().resolve()
        self.device = os.environ.get("LLM_DEVICE", "cuda:0")
        if not re.fullmatch(r"cpu|cuda:[0-9]+", self.device):
            raise ValueError("LLM_DEVICE 仅支持 cpu 或 cuda:N")
        self.model = self.tokenizer = None
        self.lock = threading.Lock()

    def info(self):
        required = ["config.json", "tokenizer.json", "tokenizer_config.json"]
        index = self.model_path / "model.safetensors.index.json"
        if index.is_file():
            try:
                shards = set(json.loads(index.read_text())["weight_map"].values())
                if not shards or any(Path(n).name != n for n in shards):
                    raise ValueError("invalid shards")
                required.extend(shards)
            except (ValueError, KeyError, TypeError):
                required.append("invalid-model-index")
        else:
            required.append("model.safetensors")
        return {"model_id": self.model_id, "installed": all((self.model_path / n).is_file() and (self.model_path / n).stat().st_size > 0 for n in required),
                "loaded": self.model is not None, "device": self.device}

    def _load(self):
        if not self.info()["installed"]:
            raise ServiceError("model_unavailable", "本地模型文件不完整，请先显式运行下载脚本。")
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"
        os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer

        if self.device.startswith("cuda:") and (not torch.cuda.is_available()
                or int(self.device.split(":")[1]) >= torch.cuda.device_count()):
            raise ServiceError("unsupported_device", "指定 CUDA 设备不可用。")
        tokenizer = AutoTokenizer.from_pretrained(self.model_path, local_files_only=True, trust_remote_code=False)
        model = AutoModelForCausalLM.from_pretrained(self.model_path, local_files_only=True,
            trust_remote_code=False, dtype=torch.float32 if self.device == "cpu" else torch.bfloat16,
            attn_implementation="sdpa").to(self.device).eval()
        self.tokenizer, self.model = tokenizer, model

    def generate(self, request):
        if not self.lock.acquire(blocking=False):
            raise ServiceError("engine_busy", "LLM 正在处理其他请求，请稍后重试。")
        loading = self.model is None
        try:
            if loading:
                self._load()
            import torch
            messages = generation_messages(request)
            last_error: ServiceError | None = None
            sampling_plan = (
                {"do_sample": False, "temperature": 1.0, "top_p": 1.0, "top_k": 50},
                {"do_sample": True, "temperature": 0.4, "top_p": 0.9, "top_k": 40},
                {"do_sample": True, "temperature": 0.7, "top_p": 0.92, "top_k": 50},
            )
            for attempt, gen_kwargs in enumerate(sampling_plan):
                attempt_messages = messages if attempt == 0 else [
                    *messages,
                    {
                        "role": "user",
                        "content": (
                            "上一次输出未通过严格 JSON 校验。请保持简洁精炼避免截断，仅输出一个完整闭合的合法 JSON 对象，"
                            "顶层只包含 title、summary、sentences 三个字段；sentences 至少包含 1 条，"
                            "每条只包含 role_key 和 text，不要输出任何额外解释或额外字段。"
                        ),
                    },
                ]
                text = self.tokenizer.apply_chat_template(
                    attempt_messages, tokenize=False, add_generation_prompt=True
                )
                inputs = self.tokenizer(text, return_tensors="pt").to(self.device)
                if inputs.input_ids.shape[1] + request.max_new_tokens > 12000:
                    raise ServiceError("input_too_long", "输入与输出预算超过服务上下文限制。", 422)
                with torch.inference_mode():
                    output = self.model.generate(
                        **inputs,
                        max_new_tokens=request.max_new_tokens,
                        pad_token_id=self.tokenizer.eos_token_id,
                        **gen_kwargs,
                    )
                tokens = output[0, inputs.input_ids.shape[1]:]
                eos = self.model.generation_config.eos_token_id
                eos = [eos] if isinstance(eos, int) else eos or []
                if len(tokens) >= request.max_new_tokens and int(tokens[-1]) not in eos:
                    last_error = ServiceError("output_truncated", "脚本输出达到 token 上限，请缩短要求或增加输出预算。", 502)
                    continue
                decoded = self.tokenizer.decode(tokens, skip_special_tokens=True)
                try:
                    script = parse_script(decoded, request.roles, request.require_all_roles)
                    return {"model_id": self.model_id, "simulated": False, "script": script}
                except ServiceError as exc:
                    recovered = _recover_model_output(decoded, request.roles, request.require_all_roles)
                    if recovered is not None:
                        logger.info("Recovered minor LLM JSON formatting drift on attempt=%d", attempt + 1)
                        return {"model_id": self.model_id, "simulated": False, "script": recovered}
                    last_error = exc
            raise last_error or ServiceError("invalid_response", "模型输出不符合脚本格式，请重新生成。", 502)
        except ServiceError:
            raise
        except Exception as exc:
            logger.error("LLM processing failed: loading=%s exception_type=%s", loading, type(exc).__name__)
            if isinstance(exc, MemoryError) or type(exc).__name__ == "OutOfMemoryError":
                raise ServiceError("out_of_memory", "LLM 加载或推理内存不足。") from exc
            code = "model_load_failed" if loading and self.model is None else "generation_failed"
            raise ServiceError(code, "LLM 加载或推理失败，请检查服务日志和本地配置。") from exc
        finally:
            self.lock.release()


def create_app(generator=None):
    engine = generator if generator is not None else QwenGenerator()
    engines = {MODEL_ID: engine, LARGE_MODEL_ID: QwenGenerator(LARGE_MODEL_ID)}
    service_lock = threading.Lock()
    app = FastAPI(title="Local Qwen Script Service", version="0.1.0")

    @app.exception_handler(ServiceError)
    async def service_error(_request, exc):
        return JSONResponse(status_code=exc.status, content={"error": {"code": exc.code, "message": exc.message}})

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request, _exc):
        return JSONResponse(status_code=422, content={"error": {"code": "validation_error", "message": "请求字段无效。"}})

    @app.get("/health")
    def health():
        return {"status": "ok"}

    @app.get("/v1/models")
    def models():
        return {"models": [item.info() for item in engines.values()]}

    @app.post("/v1/scripts/generate")
    def generate(request: GenerateRequest):
        if not service_lock.acquire(blocking=False):
            raise ServiceError("engine_busy", "LLM 正在处理其他请求，请稍后重试。")
        try:
            selected = engines[request.model_id]
            for other in engines.values():
                if other is not selected and getattr(other, "model", None) is not None:
                    other.model = other.tokenizer = None
                    import gc
                    import torch
                    gc.collect()
                    if torch.cuda.is_available():
                        torch.cuda.empty_cache()
            return selected.generate(request)
        finally:
            service_lock.release()

    return app


app = create_app()
