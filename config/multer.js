import multer from "multer";
import path from "path";

const memoryStorage = multer.memoryStorage();

const IMAGE_EXTS = [".jpg", ".jpeg", ".png", ".webp"];
const DOC_EXTS = [".pdf", ".doc", ".docx"];

const fileFilterCV = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();
  if (!DOC_EXTS.includes(ext)) {
    return cb(new Error("Seulement PDF, DOC ou DOCX autorisés"));
  }
  cb(null, true);
};

const fileFilterImage = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();
  if (!IMAGE_EXTS.includes(ext)) {
    return cb(new Error("Seulement JPG, JPEG, PNG ou WEBP autorisés"));
  }
  cb(null, true);
};

const fileFilterAttachments = (req, file, cb) => {
  const allowed = [...DOC_EXTS, ...IMAGE_EXTS];
  const ext = path.extname(file.originalname).toLowerCase();
  if (!allowed.includes(ext)) {
    return cb(new Error("Type de fichier non autorisé"));
  }
  cb(null, true);
};

export const uploadCV = multer({
  storage: memoryStorage,
  fileFilter: fileFilterCV,
  limits: { fileSize: 5 * 1024 * 1024 },
});

export const uploadImage = multer({
  storage: memoryStorage,
  fileFilter: fileFilterImage,
  limits: { fileSize: 5 * 1024 * 1024 },
});

export const uploadAttachments = multer({
  storage: memoryStorage,
  fileFilter: fileFilterAttachments,
  limits: { fileSize: 10 * 1024 * 1024 },
});

/**
 * Identity documents (ANEM registration / senior permission).
 * IMAGES ONLY — two named fields.
 */
export const uploadIdCards = multer({
  storage: memoryStorage,
  fileFilter: fileFilterImage,
  limits: { fileSize: 5 * 1024 * 1024, files: 2 },
}).fields([
  { name: "idCardFront", maxCount: 1 },
  { name: "idCardBack", maxCount: 1 },
]);

/**
 * ANEM "Bulletin" uploaded by the ADMIN when approving a candidate registration.
 * PDF or image.
 */
export const uploadBulletin = multer({
  storage: memoryStorage,
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (![".pdf", ...IMAGE_EXTS].includes(ext)) {
      return cb(new Error("Seulement PDF, JPG, JPEG, PNG ou WEBP autorisés"));
    }
    cb(null, true);
  },
  limits: { fileSize: 8 * 1024 * 1024 },
}).single("bulletin");

export const handleMulterError = (err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({ msg: "Fichier trop volumineux" });
    }
    if (err.code === "LIMIT_FILE_COUNT") {
      return res.status(400).json({ msg: "Trop de fichiers" });
    }
    if (err.code === "LIMIT_UNEXPECTED_FILE") {
      return res.status(400).json({ msg: "Champ de fichier inattendu" });
    }
    return res.status(400).json({ msg: err.message });
  }
  if (err) {
    return res.status(400).json({ msg: err.message });
  }
  next();
};

export default {
  uploadCV,
  uploadImage,
  uploadAttachments,
  uploadIdCards,
  uploadBulletin,
  handleMulterError,
};
