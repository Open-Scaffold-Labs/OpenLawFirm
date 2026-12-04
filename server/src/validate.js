// Request-body validation helper (zod). Schemas should use .strict() so that
// unknown keys are rejected with 400.
function validateBody(schema) {
  return (req, res, next) => {
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid request body',
        details: parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    req.body = parsed.data;
    next();
  };
}

module.exports = { validateBody };
