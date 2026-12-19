import { runCodeWithJudge0 } from "../services/codeExecution.js";

export const executeCode = async (req, res, next) => {
  try {
    const { code, language, stdin } = req.body;
    const result = await runCodeWithJudge0({ code, language, stdin });

    if (!result.ok) {
      return res.status(result.statusCode).json({
        success: false,
        message: result.message,
        ...(result.error ? { error: result.error } : {}),
      });
    }

    return res.json({ success: true, data: result.data });
  } catch (error) {
    next(error);
  }
};
