# Relay Brain on Kaggle

Runs Qwen3-32B inside a Kaggle notebook, checks that it plans in Relay's current format, and lets you use its plans offline.

**Relay on your computer cannot reach a server inside a Kaggle notebook.** Everything here works by moving files. It is not a live connection.

| File | Purpose |
|---|---|
| `relay-brain.ipynb` | The whole notebook: server, model, benchmark, offline plans |
| `benchmark.py` | The benchmark alone. Paste it into one cell. |
| `inference_cache.py` | Saves the compiled `llama-server` and reuses it |
| `relay-plan-schema.json` | The plan format as JSON Schema |
| `notebook-cells.json` | Source of the notebook |

`relay-brain.ipynb`, `relay-plan-schema.json` and the marked part of `benchmark.py` are generated from Relay's TypeScript (`projectPlan.ts`, `planPrompt.ts`). After changing those, run `pnpm kaggle:export`. A test fails if you forget.

## Benchmark the server that is running now

Nothing is compiled or downloaded.

1. In the running notebook, add a cell and paste all of `benchmark.py`.
2. It finds a running `llama-server` by itself, whatever its port. Only if that fails, or if the server uses a key, put this in a cell above it:
   ```python
   import os
   os.environ["RELAY_BRAIN_URL"] = "http://127.0.0.1:8080"
   os.environ["RELAY_BRAIN_API_KEY"] = "..."   # never written to the report
   ```
3. Run it. It asks for six plans and one failure diagnosis, at most 180 seconds per answer, and saves after each one.
4. Download `/kaggle/working/relay-brain-report.json`.
5. On your computer, in `project`:
   ```
   pnpm kaggle:check C:\path\to\relay-brain-report.json
   ```

Python only checks the format. `kaggle:check` applies Relay's real rules (`validatePlan`) and reports each plan as **valid**, **weak** (it would run but misses something the goal needs), **invalid** or **missing**. It exits 0 only when every plan is usable.

Reports with `goalSummary` and `subtasks` are from the old format and are refused. So is a report made with an outdated `benchmark.py`.

The first notebook started the server with `-c 4096`. That is enough for the small goals, but the full-stack plans may be cut off. For a fair result, restart the server with `-c 16384` (the model does not have to be downloaded or the server compiled again). At about 10 tokens per second, a large plan can take two to three minutes. For Qwen3 the benchmark turns thinking off, because thinking uses up the time and token limits.

## Use a Kaggle plan for a real project (offline)

1. In Relay, start a team run. Under the proposed plan, open **Use a plan from a model Relay cannot reach** and save the request. It holds your goal, file names, installed packages and saved project notes. It holds no code.
2. Add that file to the notebook as a **private** input, run the *Benchmark* cell, then the *Plan a real project* cell.
3. Download `relay-plan-reply.json` and import it in Relay.

Relay checks it like any other plan, marks it as offline, and still waits for your approval. If it cannot run, Relay lists the problems and saves a corrected request.

## Keep the compiled server between sessions

Kaggle deletes `/tmp` when a session ends, and `/kaggle/working` survives only as the output of a saved version. So the archive has to become an input.

**Save it from the notebook that is running now.** Run `inference_cache.py` as a cell with `%%writefile /kaggle/working/inference_cache.py` on its first line, then:

```python
!python /kaggle/working/inference_cache.py create --build /path/to/llama.cpp/build
```

`--build` is your CMake build folder. This writes `relay-llama-cuda-t4.tar.gz` and a `.sha256` file to `/kaggle/working`. Download both and create a **private** Kaggle dataset from them. It does not matter if Kaggle unpacks the archive; `restore` accepts both.

The `relay-llama-cuda-t4.tar.gz` made on 2026-12-22 works too, so there is no need to create it again. Its exact contents are recorded in `inference_cache.py`, and anything different is refused.

**Reuse it.** Attach that dataset, choose GPU T4 x2, and run the notebook. `restore`:

1. verifies the checksum of every file;
2. compares processor type, glibc, CUDA version and GPU architecture;
3. sets the executable permission again;
4. checks that all shared libraries are found, that the program starts, and that it sees a CUDA device.

If any check fails it says why, and only then does the notebook rebuild, at revision `7b923e60af99239b876f33c192b736623ab573cf`. `start` then loads the model and requires one real answer.

The archive holds the server and llama.cpp's own libraries. CUDA libraries come from Kaggle's image. **Model weights are never included**; keep the GGUF as a separate input.

## Connecting Relay live

Relay needs an HTTPS address in the OpenAI format, protected by a key. Kaggle does not offer that:

- The [Terms](https://www.kaggle.com/terms) limit use to "your own internal, personal, non-commercial use".
- The [Acceptable Use Policy](https://www.kaggle.com/aup) forbids abusing resources for "server farming" and "activity unrelated to ML data science".

Neither names tunnels. Whether a private tunnel is allowed is a question for Kaggle, so these tools open none.

Options that are meant for serving (check prices and terms; none has been tried with Relay):

| Option | Notes |
|---|---|
| Your own or a rented GPU machine with about 24 GB or more | Run `llama-server --api-key-file <file>` on 127.0.0.1. Reach it privately with [Tailscale Serve](https://tailscale.com/kb/1312/serve), which gives an HTTPS address only your devices can open. The cached server only fits a machine that passes the checks above. |
| [Hugging Face Inference Endpoints](https://huggingface.co/docs/inference-endpoints/engines/llama_cpp) | Runs GGUF files with llama.cpp and gives an OpenAI-compatible address. Paid by time. |
| [Runpod Serverless](https://docs.runpod.io/serverless/vllm/openai-compatibility) | vLLM at `https://api.runpod.ai/v2/<id>/openai/v1` with a Runpod key. Paid by use. |

Colab does not fit: its [rules](https://research.google.com/colaboratory/faq.html) forbid "web service offerings not related to interactive compute with Colab".

Then in Relay: **AI employees → Brain**, enter the address and model name, set `CUSTOM_OPENAI_API_KEY` in Relay's `.env`, and press **Check servers** and **Test connection**. Local Qwen remains the backup.
