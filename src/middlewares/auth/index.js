// src/middlewares/auth/index.js
const { verifyAccess } = require("../../utils/jwt");
const { getPool } = require("../../lib/db");

/**
 * On autorise le token en query string UNIQUEMENT
 * pour la route SSE /api/events/stream (et équivalent).
 */
const ALLOW_QUERY_TOKEN_PATHS = ["/api/events/stream", "/events/stream"];

function extractToken(req) {
  // 1) Authorization: Bearer <token>
  const auth = req.headers.authorization || req.headers.Authorization;
  if (typeof auth === "string") {
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (m) return m[1].trim();
  }

  // 2) x-access-token (fallback header interne)
  const x = req.headers["x-access-token"];
  if (typeof x === "string" && x.trim()) return x.trim();

  // 3) query ?access_token= (autorisé seulement pour certaines routes)
  if (req.query && req.query.access_token) {
    const tokenFromQuery = String(req.query.access_token).trim();

    const baseUrl = req.baseUrl || "";
    const path = req.path || "";
    const fullPath = (baseUrl + path).split("?")[0];

    const ok = ALLOW_QUERY_TOKEN_PATHS.includes(fullPath);
    if (ok) return tokenFromQuery;
  }

  return null;
}

function toPosInt(x) {
  const n = Number(x);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/**
 * ✅ Accès double rôle (ex. un commercial qui devient aussi gestionnaire) :
 * l'accès aux espaces commercial/gestionnaire ne se base plus uniquement sur
 * `users.role` (une seule valeur) mais aussi sur la présence d'une ligne
 * de profil dans la table dédiée — les deux peuvent coexister pour un
 * même user_id, `users.role` reste juste le "rôle principal" affiché.
 * Utilisé à la fois par attachUserOrThrow (requêtes authentifiées) et par
 * le login (pour renvoyer les flags dès la connexion).
 */
async function getProfileFlags(pool, userId) {
  const [[cp]] = await pool.query(
    "SELECT 1 x FROM commercial_profiles WHERE user_id=? LIMIT 1",
    [userId]
  );

  // ✅ Gestionnaire d'entrepôt : même principe que commercial, sauf que la
  // table warehouse_managers (module Stock, Phase 1) peut ne pas encore
  // exister sur un environnement pas à jour — on avale l'erreur plutôt
  // que de casser le login/attachUser pour tout le monde.
  let wp = null;
  try {
    const [[row]] = await pool.query(
      "SELECT 1 x FROM warehouse_managers WHERE user_id=? AND is_active=1 LIMIT 1",
      [userId]
    );
    wp = row || null;
  } catch {
    wp = null;
  }

  return {
    has_commercial_profile: !!cp,
    has_warehouse_manager_profile: !!wp,
  };
}

/**
 * ✅ Isolation par entreprise : une entreprise (companies/company_members)
 * peut regrouper plusieurs boutiques (shops.company_id) - tous ses membres
 * actifs voient alors les mêmes commandes/produits/dépenses, au lieu
 * d'être limités à leur seule boutique (owner_id). Sans entreprise
 * (company_id = null, cas historique), comportement inchangé : la seule
 * boutique du user via owner_id.
 *
 * Avalé en try/catch comme warehouse_managers ci-dessus : company_id
 * peut ne pas encore exister sur un environnement pas à jour, ça ne doit
 * jamais casser le login pour tout le monde.
 */
async function resolveCompanyScope(pool, userId) {
  try {
    const [[membership]] = await pool.query(
      "SELECT company_id FROM company_members WHERE user_id=? AND status='ACTIVE' LIMIT 1",
      [userId],
    );
    const companyId = membership?.company_id != null ? Number(membership.company_id) : null;

    const [rows] = companyId
      ? await pool.query("SELECT id FROM shops WHERE company_id=?", [companyId])
      : await pool.query("SELECT id FROM shops WHERE owner_id=?", [userId]);

    return {
      company_id: companyId,
      vendor_shop_ids: rows.map((r) => Number(r.id)),
    };
  } catch {
    return { company_id: null, vendor_shop_ids: [] };
  }
}

/**
 * ✅ Impersonation support (robuste)
 * - payload peut contenir: actor_admin_id, impersonate_shop_id, impersonate_user_id
 * - DB = source de vérité pour role du "vrai" token owner (admin/user)
 * - effective_user_id/effective_role/effective_shop_id = qui agit réellement
 */
async function attachUserOrThrow(req) {
  const token = extractToken(req);
  if (!token) {
    const err = new Error("No token");
    err.status = 401;
    throw err;
  }

  let payload;
  try {
    payload = verifyAccess(token);
  } catch {
    const err = new Error("Invalid token");
    err.status = 401;
    throw err;
  }

  const id = toPosInt(payload?.id ?? payload?.sub ?? payload?.user_id);
  if (!id) {
    const err = new Error("Invalid token payload");
    err.status = 401;
    throw err;
  }

  const pool = getPool();

  // ✅ user réel du token (admin ou user normal)
  const [rows] = await pool.query(
    "SELECT id, phone, role FROM users WHERE id=? LIMIT 1",
    [id]
  );
  const u = rows && rows[0];
  if (!u) {
    const err = new Error("Unauthorized");
    err.status = 401;
    throw err;
  }

  const role = String(u.role || "").trim().toUpperCase();

  // payload impersonation (si présent)
  const actor_admin_id = toPosInt(payload?.actor_admin_id) || null;
  const impersonate_shop_id = toPosInt(payload?.impersonate_shop_id) || null;
  const impersonate_user_id = toPosInt(payload?.impersonate_user_id) || null;

  const is_impersonating =
    (role === "ADMIN" || role === "SUPER_ADMIN") &&
    (!!impersonate_shop_id || !!impersonate_user_id);

  // ✅ resolve "effective_user_id" + effective_role + effective_shop_id
  let effective_user_id = u.id;
  let effective_role = role;
  let effective_shop_id = null;

  if (is_impersonating) {
    // 1) si impersonate_user_id fourni -> role/user = source
    if (impersonate_user_id) {
      const [tr] = await pool.query(
        "SELECT id, role FROM users WHERE id=? LIMIT 1",
        [impersonate_user_id]
      );
      const tu = tr && tr[0];
      if (tu) {
        effective_user_id = Number(tu.id);
        effective_role = String(tu.role || "").trim().toUpperCase();
      }
    }

    // 2) si shop_id fourni -> essayer de résoudre owner + fixer effective_shop_id
    if (impersonate_shop_id) {
      const [sr] = await pool.query(
        "SELECT id, owner_id FROM shops WHERE id=? LIMIT 1",
        [impersonate_shop_id]
      );
      const shop = sr && sr[0];
      if (shop) {
        effective_shop_id = Number(shop.id);

        // si pas encore d’effective_user_id (pas fourni) -> owner_id devient effective_user_id
        if (!impersonate_user_id && shop.owner_id) {
          const ownerId = Number(shop.owner_id);
          if (ownerId > 0) {
            const [or] = await pool.query(
              "SELECT id, role FROM users WHERE id=? LIMIT 1",
              [ownerId]
            );
            const ou = or && or[0];
            if (ou) {
              effective_user_id = Number(ou.id);
              effective_role = String(ou.role || "").trim().toUpperCase();
            } else {
              effective_user_id = ownerId;
            }
          }
        }
      }
    }

    // si on n’a pas trouvé shop_id, essayer de prendre le 1er shop du user effectif
    if (!effective_shop_id && effective_user_id) {
      const [sr2] = await pool.query(
        "SELECT id FROM shops WHERE owner_id=? ORDER BY id ASC LIMIT 1",
        [effective_user_id]
      );
      if (sr2 && sr2[0]?.id) effective_shop_id = Number(sr2[0].id);
    }
  }

  const profileFlags = await getProfileFlags(pool, effective_user_id);
  const companyScope = await resolveCompanyScope(pool, effective_user_id);

  req.user = {
    // ✅ identité réelle (token owner)
    id: Number(u.id),
    uid: String(u.id),
    phone: u.phone,
    role,

    // ✅ impersonation raw infos
    actor_admin_id: is_impersonating ? (actor_admin_id || Number(u.id)) : null,
    impersonate_shop_id: is_impersonating ? impersonate_shop_id : null,
    impersonate_user_id: is_impersonating ? impersonate_user_id : null,
    is_impersonating: !!is_impersonating,

    // ✅ identité "qui agit réellement"
    effective_user_id: Number(effective_user_id),
    effective_role: String(effective_role || role),
    effective_shop_id: effective_shop_id != null ? Number(effective_shop_id) : null,

    // ✅ isolation par entreprise (voir resolveCompanyScope ci-dessus) -
    // vendor_shop_ids remplace un simple "owner_id = req.user.id" partout
    // où un vendeur/fournisseur ne doit voir que ses propres données.
    company_id: companyScope.company_id,
    vendor_shop_ids: companyScope.vendor_shop_ids,

    // ✅ accès double rôle (voir getProfileFlags)
    ...profileFlags,
  };
}

async function authRequired(req, res, next) {
  if (req.method === "OPTIONS") return next();
  try {
    await attachUserOrThrow(req);
    return next();
  } catch (e) {
    const status = e?.status || 401;
    return res.status(status).json({ error: e?.message || "Unauthorized" });
  }
}

async function optionalAuth(req, _res, next) {
  if (req.method === "OPTIONS") return next();
  try {
    const token = extractToken(req);
    if (token) await attachUserOrThrow(req);
  } catch {
  } finally {
    return next();
  }
}

function requireRole(...roles) {
  const allowed = (roles || []).map((r) => String(r || "").toUpperCase());
  return async (req, res, next) => {
    if (req.method === "OPTIONS") return next();
    try {
      if (!req.user) await attachUserOrThrow(req);

      // ✅ IMPORTANT:
      // requireRole garde le rôle réel (ADMIN reste ADMIN même en impersonation)
      const role = String(req.user?.role || "").toUpperCase();

      // ✅ SUPER_ADMIN (demande client, 2026-12-04) : passe toujours, quelle
      // que soit la liste de rôles attendue — "tous les accès" veut dire
      // ne jamais être bloqué par un requireRole(...) existant ou futur,
      // plutôt que de devoir lister SUPER_ADMIN partout dans le code.
      if (role === "SUPER_ADMIN") return next();

      if (allowed.length && !allowed.includes(role)) {
        return res
          .status(403)
          .json({ error: `Forbidden: requires role ${allowed.join(" or ")}` });
      }
      return next();
    } catch (e) {
      const status = e?.status || 401;
      return res.status(status).json({ error: e?.message || "Unauthorized" });
    }
  };
}

/* =========================
 * Role helpers (✅ basés sur effective_role)
 * =======================*/
function getActingRole(u) {
  return String(u?.effective_role || u?.role || "").toUpperCase();
}

// ✅ SUPER_ADMIN compte comme ADMIN partout où isAdmin() est utilisé —
// voir aussi requireRole ci-dessus (même principe, bypass direct).
const isAdmin = (u) => {
  const r = String(u?.role || "").toUpperCase();
  return r === "ADMIN" || r === "SUPER_ADMIN";
};

const isSuperAdmin = (u) => String(u?.role || "").toUpperCase() === "SUPER_ADMIN";

const isVendor = (u) => {
  const r = getActingRole(u);
  return r === "VENDEUR" || r === "VENDOR" || r === "SELLER";
};

const isSupplier = (u) => {
  const r = getActingRole(u);
  return r === "FOURNISSEUR" || r === "SUPPLIER";
};

const isRestaurant = (u) => getActingRole(u) === "RESTAURANT";

// ✅ Accès double rôle : vrai si rôle principal correspond OU si l'utilisateur
// a une ligne de profil dans la table dédiée (voir getProfileFlags).
const isCommercial = (u) =>
  getActingRole(u) === "COMMERCIAL" || !!u?.has_commercial_profile;

const isWarehouseManager = (u) => !!u?.has_warehouse_manager_profile;

// ✅ Garde générique basée sur une fonction de capacité (isCommercial/...)
// plutôt que sur un match de rôle strict — même forme que requireRole pour
// rester un remplacement direct sur les routes en libre-service.
function requireCapability(checkFn, label) {
  return async (req, res, next) => {
    if (req.method === "OPTIONS") return next();
    try {
      if (!req.user) await attachUserOrThrow(req);
      if (!checkFn(req.user) && !isSuperAdmin(req.user)) {
        return res
          .status(403)
          .json({ error: `Forbidden: requires ${label} capability` });
      }
      return next();
    } catch (e) {
      const status = e?.status || 401;
      return res.status(status).json({ error: e?.message || "Unauthorized" });
    }
  };
}

module.exports = {
  authRequired,
  optionalAuth,
  requireRole,
  requireCapability,
  getProfileFlags,
  resolveCompanyScope,
  isAdmin,
  isSuperAdmin,
  isVendor,
  isSupplier,
  isRestaurant,
  isCommercial,
  isWarehouseManager,
};