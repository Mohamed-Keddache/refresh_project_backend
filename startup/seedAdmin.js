import bcrypt from "bcryptjs";
import User from "../models/User.js";
import Admin from "../models/Admin.js";

const getConfig = () => ({
  nom: process.env.ADMIN_NAME?.trim() || "Super Admin",
  email: (process.env.ADMIN_EMAIL || "admin@gmail.com").toLowerCase().trim(),
  password: process.env.ADMIN_PASSWORD || "Admin",
});

export const seedAdmin = async () => {
  try {
    const { nom, email, password } = getConfig();

    let user = await User.findOne({ email });

    if (!user) {
      const hash = await bcrypt.hash(password, 12);
      user = await User.create({
        nom,
        email,
        motDePasse: hash,
        role: "admin",
        hasPassword: true, // ← indispensable, sinon login = OAUTH_ONLY_ACCOUNT
        emailVerified: true,
        accountStatus: "active",
        tokenVersion: 0,
      });
      console.log(`👑 Super admin créé : ${email}`);
      if (!process.env.ADMIN_PASSWORD) {
        console.warn(
          `⚠️  ADMIN_PASSWORD absent du .env — mot de passe temporaire : ${password}`,
        );
      }
    } else {
      // Auto-réparation d'un admin existant (ex: base restaurée, champ manquant)
      const set = {};
      const unset = {};

      if (user.role !== "admin") set.role = "admin";
      if (user.hasPassword !== true) set.hasPassword = true;
      if (user.emailVerified !== true) set.emailVerified = true;
      if (user.accountStatus !== "active") {
        set.accountStatus = "active";
        unset.suspensionReason = 1;
        unset.suspendedUntil = 1;
      }
      if (user.tokenVersion === undefined || user.tokenVersion === null) {
        set.tokenVersion = 0;
      }

      // Réinitialisation volontaire du mot de passe : ADMIN_RESET_PASSWORD=true
      if (process.env.ADMIN_RESET_PASSWORD === "true") {
        set.motDePasse = await bcrypt.hash(password, 12);
        set.hasPassword = true;
        set.tokenVersion = (user.tokenVersion || 0) + 1; // invalide les vieux JWT
        console.log("🔑 Mot de passe super admin réinitialisé");
      }

      if (Object.keys(set).length > 0 || Object.keys(unset).length > 0) {
        const update = {};
        if (Object.keys(set).length) update.$set = set;
        if (Object.keys(unset).length) update.$unset = unset;
        await User.updateOne({ _id: user._id }, update);
        console.log("🔧 Compte super admin réparé");
      }
    }

    // Profil Admin associé
    let admin = await Admin.findOne({ userId: user._id });
    if (!admin) {
      await Admin.create({
        userId: user._id,
        label: "super_admin",
        status: "active",
      });
      console.log("👑 Profil Admin (super_admin) créé");
    } else if (admin.label !== "super_admin" || admin.status !== "active") {
      admin.label = "super_admin";
      admin.status = "active";
      admin.suspensionReason = undefined;
      admin.suspendedUntil = undefined;
      await admin.save();
      console.log("🔧 Profil Admin réparé (super_admin / active)");
    }

    // Filet de sécurité : remplace définitivement fix-users.js
    const repaired = await User.updateMany(
      {
        hasPassword: { $ne: true },
        $or: [
          { oauthProviders: { $exists: false } },
          { oauthProviders: { $size: 0 } },
        ],
      },
      { $set: { hasPassword: true } },
    );
    if (repaired.modifiedCount > 0) {
      console.log(
        `🛠️  ${repaired.modifiedCount} compte(s) local(aux) réparé(s) (hasPassword)`,
      );
    }
  } catch (err) {
    console.error("❌ seedAdmin:", err.message);
  }
};

export default seedAdmin;
