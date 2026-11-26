import jwt from "jsonwebtoken";

export const optionalAuth = (req, res, next) => {
  const header = req.headers.authorization || req.header("Authorization");

  if (!header) {
    req.user = null;
    return next();
  }

  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : header;

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = { ...decoded, id: decoded.id, _id: decoded.id };
  } catch (err) {
    req.user = null;
  }
  next();
};

export default optionalAuth;
