const LANGUAGE_MAP = {
  javascript: 102, // Node.js 22.08.0
  typescript: 101, // TypeScript 5.6.2
  python: 100, // Python 3.12.5
  java: 91, // Java JDK 17.0.6
  cpp: 105, // C++ GCC 14.1.0
  "c++": 105,
  c: 105,
};

export const SUPPORTED_LANGUAGES = Object.keys(LANGUAGE_MAP);

export const runCodeWithJudge0 = async ({ code, language, stdin = "", timeoutMs = 12000 }) => {
  if (!code || typeof code !== "string" || !code.trim() || !language) {
    return {
      ok: false,
      statusCode: 400,
      message: "Code and language are required.",
    };
  }

  const languageId = LANGUAGE_MAP[String(language).toLowerCase()];
  if (!languageId) {
    return {
      ok: false,
      statusCode: 400,
      message: `Language ${language} is not supported. Supported: ${SUPPORTED_LANGUAGES.join(", ")}`,
    };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetch("https://ce.judge0.com/submissions?base64_encoded=false&wait=true", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        source_code: code,
        language_id: languageId,
        stdin: stdin || "",
      }),
      signal: controller.signal,
    });
  } catch (fetchErr) {
    clearTimeout(timeoutId);
    if (fetchErr.name === "AbortError") {
      return {
        ok: false,
        statusCode: 504,
        message: "Code execution timed out (limit exceeded).",
      };
    }
    throw fetchErr;
  } finally {
    clearTimeout(timeoutId);
  }

  const textData = await response.text();
  let data;
  try {
    data = JSON.parse(textData);
  } catch {
    console.error("Judge0 API returned non-JSON:", textData.substring(0, 200));
    return {
      ok: false,
      statusCode: 502,
      message: "Code execution service is currently unavailable or returned an invalid response.",
      error: "Invalid response from execution engine",
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      statusCode: response.status,
      message: data?.message || "Failed to execute code",
      error: data,
    };
  }

  const stdout = data.stdout || "";
  const stderr = data.stderr || "";
  const compileOutput = data.compile_output || "";
  const statusMessage = data.status?.description || data.message || "";
  const combinedOutput =
    [stdout, stderr].filter(Boolean).join("\n") ||
    compileOutput ||
    statusMessage ||
    "Execution complete with no output.";

  let formattedData;

  // Status ID 6 = Compilation Error
  if (data.status?.id === 6) {
    formattedData = {
      compile: {
        output: compileOutput || stderr || statusMessage || "Compilation Error",
      },
      run: {
        output: compileOutput || stderr || statusMessage || "Compilation Error",
        code: 1,
      },
    };
  } else {
    formattedData = {
      run: {
        output: combinedOutput,
        code: data.status?.id === 3 ? 0 : 1, // 3 = Accepted
        stderr,
        stdout,
        status: statusMessage,
      },
    };
  }

  return {
    ok: true,
    statusCode: 200,
    data: formattedData,
  };
};
