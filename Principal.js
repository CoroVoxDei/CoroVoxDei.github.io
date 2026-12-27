import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut, onAuthStateChanged, GoogleAuthProvider, signInWithPopup, sendPasswordResetEmail, updatePassword } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import { getFirestore, doc, setDoc, getDoc, onSnapshot, collection, getDocs, deleteDoc, increment } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";

/* ========================
   CONFIGURACIÓN DE FIREBASE (NUBE REAL EN PRODUCCIÓN)
======================== */
const firebaseConfig = {
  apiKey: "AIzaSyCbPlWwHtl1m3mj34MIP2rNHQjXZPIqzVk",
  authDomain: "cancionero-vox-dei.firebaseapp.com",
  projectId: "cancionero-vox-dei",
  storageBucket: "cancionero-vox-dei.firebasestorage.app",
  messagingSenderId: "175902980655",
  appId: "1:175902980655:web:338fe5a7e7e85e53dee4da",
  measurementId: "G-XKXH8TX5V0"
};

let app, auth, db;
let isFirebaseReal = false;

try {
  app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  // Inicialización de Firestore compatible con CDN y con base de datos por defecto
  try {
    db = firebaseConfig.firestoreDatabaseId && firebaseConfig.firestoreDatabaseId !== "(default)"
      ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
      : getFirestore(app);
  } catch (dbErr) {
    db = getFirestore(app);
  }
  isFirebaseReal = true;
  console.log("☁️ Firebase inicializado correctamente.");
  window.db = db;
  window.auth = auth;
  window.firebaseApp = app;
  window.isFirebaseReal = isFirebaseReal;
} catch (err) {
  console.warn("⚠️ Firebase en modo offline/local:", err);
  isFirebaseReal = false;
}


// Helper seguro para ejecutar código cuando el DOM esté listo o si ya ha cargado
function onDomReady(fn) {
  if (document.readyState === "complete" || document.readyState === "interactive") {
    setTimeout(fn, 0);
  } else {
    document.addEventListener("DOMContentLoaded", fn);
  }
}

// Escapa texto no confiable antes de insertarlo en plantillas innerHTML (previene XSS)
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
window.escapeHtml = escapeHtml;

// Limpia el HTML de una letra con acordes antes de mostrarlo (DOMPurify, archivo purify.min.js).
// Solo deja las etiquetas que usa una letra; quita scripts, eventos (onerror, onclick...) y enlaces.
const LYRICS_ALLOWED_TAGS = ["span", "b", "strong", "i", "em", "u", "s", "br", "p", "div", "pre", "mark", "sub", "sup"];
const LYRICS_ALLOWED_ATTR = ["class", "style"];
function sanitizeLyricsHtml(html) {
  const text = String(html ?? "");
  if (window.DOMPurify) {
    return window.DOMPurify.sanitize(text, { ALLOWED_TAGS: LYRICS_ALLOWED_TAGS, ALLOWED_ATTR: LYRICS_ALLOWED_ATTR });
  }
  // Si DOMPurify no cargó, se muestra como texto plano (seguro, sin colores de acordes)
  return escapeHtml(text);
}
window.sanitizeLyricsHtml = sanitizeLyricsHtml;

// Una sola descarga compartida de songs-catalog.json (antes se pedía 4 veces)
let _catalogFetchPromise = null;
function fetchCatalogOnce() {
  if (!_catalogFetchPromise) {
    _catalogFetchPromise = fetch("songs-catalog.json")
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .catch(function (err) {
        _catalogFetchPromise = null; // permite reintentar si falló
        throw err;
      });
  }
  return _catalogFetchPromise;
}

// ---------------------------------------------------------------------------
// CATÁLOGO DE CANCIONES: la nube (Firestore) es la única copia oficial.
// La copia local solo sirve para abrir rápido y sin conexión.
// ---------------------------------------------------------------------------
const CATALOG_CACHE_KEY = "voxdei_cached_songs_catalog";
const CATALOG_VERSION_KEY = "voxdei_catalog_version";     // versión de la nube con la que se descargó la copia local (solo si vino de la nube)
const CATALOG_CHECKED_KEY = "voxdei_catalog_checked_at";  // cuándo se leyó por última vez el catálogo completo de la nube
const CATALOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;       // aunque la versión no cambie, se vuelve a leer completo cada 7 días
let catalogFromCloud = false;                              // en esta sesión ya se cargó el catálogo desde la nube
let cloudSongKeys = null;                                  // claves título--autor de lo que hay en la nube (null = no se pudo leer completo)

function normalizeForKey(value) {
  return String(value || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
}

function songKeyOf(song) {
  const title = normalizeForKey(song.title);
  const author = normalizeForKey(song.author);
  return title + (author ? "--" + author : "");
}

// Guarda la copia local; nunca la vacía con una lista vacía
function persistCatalogCache(list) {
  if (!Array.isArray(list) || list.length === 0) return;
  try {
    localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify(list));
  } catch (e) {
    // Almacenamiento lleno o bloqueado: el catálogo sigue disponible en memoria
  }
}

// Versión del catálogo en la nube: un documento pequeño que sube cada vez que un editor guarda o borra una canción
async function fetchCatalogVersion() {
  if (!isFirebaseReal || !db) return null;
  try {
    const snap = await getDoc(doc(db, "app_config", "catalog_version"));
    return snap.exists() ? (snap.data().version ?? 0) : 0;
  } catch (e) {
    return null;
  }
}

async function bumpCatalogVersion() {
  if (!isFirebaseReal || !db) return false;
  try {
    await setDoc(doc(db, "app_config", "catalog_version"), {
      version: Date.now(),
      updatedAt: new Date().toISOString(),
      updatedBy: window.getCurrentUser()?.email || "director"
    }, { merge: true });
    return true;
  } catch (e) {
    console.warn("No se pudo avisar el cambio del catálogo:", e?.message || e);
    return false;
  }
}
window.bumpCatalogVersion = bumpCatalogVersion;

// Cambios del editor sobre la lista del catálogo en memoria (y su copia local)
function upsertCatalogEntry(payload) {
  if (!payload || !payload.title) return;
  const list = Array.isArray(window.rawCatalogSongs) ? [...window.rawCatalogSongs] : [];
  const entry = {
    id: payload.id,
    title: payload.title,
    author: payload.author || "",
    category: payload.category || "Entrada",
    lyrics: payload.lyrics || "",
    audio: payload.audio || "",
    youtube: payload.youtube || "",
    tags: payload.tags || "",
    cover: payload.cover || "",
    updatedAt: payload.updatedAt || new Date().toISOString()
  };
  const sameSong = (s) => (entry.id && s.id === entry.id)
    || (payload.originalId && s.id === payload.originalId)
    || songKeyOf(s) === songKeyOf(entry);
  const index = list.findIndex(sameSong);
  if (index >= 0) list[index] = { ...list[index], ...entry };
  else list.unshift(entry);
  window.rawCatalogSongs = list;
  persistCatalogCache(list);
}

function removeCatalogEntry(songId, title, author) {
  const key = songKeyOf({ title, author });
  const list = (Array.isArray(window.rawCatalogSongs) ? window.rawCatalogSongs : [])
    .filter((s) => !((songId && s.id === songId) || songKeyOf(s) === key));
  window.rawCatalogSongs = list;
  try {
    localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify(list));
  } catch (e) {
    // Almacenamiento lleno o bloqueado: el catálogo sigue disponible en memoria
  }
}
window.removeCatalogEntry = removeCatalogEntry;

// Limpieza (una sola vez) de copias locales antiguas que ya no se usan. Se deja un respaldo por si acaso.
(function migrateLocalSongCopies() {
  try {
    const oldCustom = localStorage.getItem("voxdei_custom_cloud_songs");
    if (oldCustom && !localStorage.getItem("voxdei_backup_custom_songs")) {
      localStorage.setItem("voxdei_backup_custom_songs", oldCustom);
    }
    localStorage.removeItem("voxdei_custom_cloud_songs");
    localStorage.removeItem("voxdei_song_category_overrides");
    if (localStorage.getItem(CATALOG_CACHE_KEY)) localStorage.removeItem("voxdei_offline_songs_catalog");
  } catch (e) {
    // Almacenamiento bloqueado: no hay copias viejas que borrar
  }
})();

// Precarga inmediata del catálogo de canciones y depuración de canciones mock
(function preloadCatalog() {
  try {
    const cached = localStorage.getItem("voxdei_cached_songs_catalog");
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed) && parsed.length > 0) {
        window.rawCatalogSongs = parsed.filter(s => (s.title || "").toLowerCase().trim() !== "el señor es mi pastor");
      }
    }
  } catch (e) {
    // Copia guardada ilegible: se ignora y el catálogo se carga de la forma normal
  }
})();

/* ==========================================================================
   FUNCIÓN GLOBAL DE NOTIFICACIONES TOAST (ELEGANTE Y SIN POPUPS NATIVOS)
   ========================================================================== */
let _lastToastText = "";
let _lastToastTime = 0;

function showToast(message, type = "info", duration = 3000) {
  if (!message) return;
  const cleanMsg = String(message).trim();
  const now = Date.now();
  // Evitar notificaciones duplicadas o repetidas en menos de 3.5 segundos
  if (cleanMsg === _lastToastText && (now - _lastToastTime) < 3500) {
    return;
  }
  _lastToastText = cleanMsg;
  _lastToastTime = now;

  let container = document.getElementById("toastContainer");
  if (!container) {
    container = document.createElement("div");
    container.id = "toastContainer";
    container.className = "toast-container";
    document.body.appendChild(container);
  }

  const toast = document.createElement("div");
  toast.className = `toast-item toast-${type}`;

  let iconName = "info";
  if (type === "success") iconName = "check-circle";
  if (type === "error") iconName = "alert-triangle";
  if (type === "warning") iconName = "alert-circle";

  toast.innerHTML = `
    <i data-lucide="${iconName}" class="toast-icon"></i>
    <span class="toast-message">${escapeHtml(message).replace(/\n/g, '<br>')}</span>
    <button class="toast-close" aria-label="Cerrar">&times;</button>
  `;

  const closeBtn = toast.querySelector(".toast-close");
  if (closeBtn) {
    closeBtn.addEventListener("click", () => {
      toast.classList.add("toast-hiding");
      setTimeout(() => toast.remove(), 300);
    });
  }

  container.appendChild(toast);
  if (window.lucide) window.lucide.createIcons();

  requestAnimationFrame(() => {
    toast.classList.add("toast-showing");
  });

  setTimeout(() => {
    if (toast.parentNode) {
      toast.classList.add("toast-hiding");
      setTimeout(() => toast.remove(), 300);
    }
  }, duration);
}
window.showToast = showToast;

function showConfirmModal({
  title = "Confirmar acción",
  message = "¿Estás seguro de realizar esta acción?",
  confirmText = "Aceptar",
  cancelText = "Cancelar",
  danger = true,
  icon = "help-circle"
} = {}) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "custom-dialog-overlay";
    
    overlay.innerHTML = `
      <div class="custom-dialog-box">
        <div class="custom-dialog-header">
          <div class="custom-dialog-icon-badge ${danger ? 'danger' : 'info'}">
            <i data-lucide="${icon}"></i>
          </div>
          <h3 class="custom-dialog-title">${escapeHtml(title)}</h3>
        </div>
        <p class="custom-dialog-message">${escapeHtml(message).replace(/\n/g, '<br>')}</p>
        <div class="custom-dialog-actions">
          <button type="button" class="custom-dialog-btn btn-cancel">${escapeHtml(cancelText)}</button>
          <button type="button" class="custom-dialog-btn ${danger ? 'btn-danger' : 'btn-primary'}">${escapeHtml(confirmText)}</button>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);
    if (window.lucide) window.lucide.createIcons();

    requestAnimationFrame(() => {
      overlay.classList.add("showing");
    });

    const btnCancel = overlay.querySelector(".btn-cancel");
    const btnConfirm = overlay.querySelector(".btn-primary, .btn-danger");

    const cleanup = (result) => {
      overlay.classList.remove("showing");
      overlay.classList.add("hiding");
      setTimeout(() => {
        overlay.remove();
        resolve(result);
      }, 250);
    };

    btnCancel?.addEventListener("click", () => cleanup(false));
    btnConfirm?.addEventListener("click", () => cleanup(true));
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) cleanup(false);
    });
  });
}
window.showConfirmModal = showConfirmModal;

function showPromptModal({
  title = "Ingresar dato",
  message = "Por favor ingresa la información solicitada:",
  defaultValue = "",
  placeholder = "",
  inputType = "text",
  confirmText = "Aceptar",
  cancelText = "Cancelar"
} = {}) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "custom-dialog-overlay";
    
    overlay.innerHTML = `
      <div class="custom-dialog-box">
        <div class="custom-dialog-header">
          <div class="custom-dialog-icon-badge info">
            <i data-lucide="edit-3"></i>
          </div>
          <h3 class="custom-dialog-title">${escapeHtml(title)}</h3>
        </div>
        <p class="custom-dialog-message">${escapeHtml(message).replace(/\n/g, '<br>')}</p>
        <div class="custom-dialog-input-group">
          <input type="${inputType}" class="custom-dialog-input" value="${defaultValue.replace(/"/g, '&quot;')}" placeholder="${placeholder.replace(/"/g, '&quot;')}" />
        </div>
        <div class="custom-dialog-actions">
          <button type="button" class="custom-dialog-btn btn-cancel">${escapeHtml(cancelText)}</button>
          <button type="button" class="custom-dialog-btn btn-primary">${escapeHtml(confirmText)}</button>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);
    if (window.lucide) window.lucide.createIcons();

    const input = overlay.querySelector(".custom-dialog-input");
    requestAnimationFrame(() => {
      overlay.classList.add("showing");
      if (input) {
        input.focus();
        input.select();
      }
    });

    const btnCancel = overlay.querySelector(".btn-cancel");
    const btnConfirm = overlay.querySelector(".btn-primary");

    const cleanup = (result) => {
      overlay.classList.remove("showing");
      overlay.classList.add("hiding");
      setTimeout(() => {
        overlay.remove();
        resolve(result);
      }, 250);
    };

    btnCancel?.addEventListener("click", () => cleanup(null));
    btnConfirm?.addEventListener("click", () => {
      cleanup(input ? input.value : "");
    });
    input?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        cleanup(input.value);
      } else if (e.key === "Escape") {
        cleanup(null);
      }
    });
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) cleanup(null);
    });
  });
}
window.showPromptModal = showPromptModal;

// --- ENGINE DE AUTENTICACIÓN HÍBRIDO (FIREBASE + LOCALSTORAGE) ---
const AuthEngine = {
  currentUser: null,

  getCurrentUser: function() {
    if (AuthEngine.currentUser) return AuthEngine.currentUser;
    if (isFirebaseReal && auth?.currentUser) {
      AuthEngine.currentUser = auth.currentUser;
      return auth.currentUser;
    }
    const cached = localStorage.getItem("voxdei_last_logged_user");
    if (cached) {
      try {
        const u = JSON.parse(cached);
        AuthEngine.currentUser = u;
        return u;
      } catch (e) {
        // Usuario guardado ilegible: se trata como si no hubiera sesión
      }
    }
    return null;
  },

  onAuthStateChanged: function(callback) {
    if (isFirebaseReal) {
      onAuthStateChanged(auth, (user) => {
        AuthEngine.currentUser = user;
        if (user) {
          localStorage.setItem("voxdei_last_logged_user", JSON.stringify({ uid: user.uid, email: user.email, displayName: user.displayName }));
        } else {
          localStorage.removeItem("voxdei_last_logged_user");
        }
        callback(user);
      });
    } else {
      // Sin Firebase no se acepta ninguna sesión guardada localmente
      AuthEngine.currentUser = null;
      callback(null);
    }
  },

  // Suma 1 al contador público de la comunidad (solo funciona si el documento stats/community ya existe)
  bumpCommunityCounter: async function() {
    try {
      await setDoc(doc(db, "stats", "community"), { registeredUsers: increment(1) }, { merge: true });
    } catch (e) { /* sin documento contador: se ignora */ }
  },

  signInWithGoogle: async function() {
    if (isFirebaseReal) {
      const provider = new GoogleAuthProvider();
      const userCredential = await signInWithPopup(auth, provider);
      let isNewUser = false;
      try {
        isNewUser = !(await getDoc(doc(db, "users", userCredential.user.uid))).exists();
      } catch (e) {
        console.warn("No se pudo comprobar si la cuenta ya existía:", e);
      }
      try {
        // Solo se crea la primera vez: así no se pisa su fecha de registro cada vez que entra
        if (isNewUser) {
          await setDoc(doc(db, "users", userCredential.user.uid), {
            email: userCredential.user.email,
            createdAt: new Date().toISOString(),
            provider: "google"
          }, { merge: true });
          await AuthEngine.bumpCommunityCounter();
        }
      } catch (e) {
        console.warn("No se pudo guardar la estadística en Firestore:", e);
      }
      return userCredential.user;
    } else {
      throw new Error("El servicio de autenticación no está disponible. Recarga la página e inténtalo de nuevo.");
    }
  },


  
  signUp: async function(email, password) {
    if (isFirebaseReal) {
      const userCredential = await createUserWithEmailAndPassword(auth, email, password);
      try {
        await setDoc(doc(db, "users", userCredential.user.uid), {
          email: email,
          createdAt: new Date().toISOString()
        });
        await AuthEngine.bumpCommunityCounter();
      } catch (e) {
        console.warn("No se pudo guardar la estadística en Firestore:", e);
      }
      return userCredential.user;
    } else {
      throw new Error("El servicio de autenticación no está disponible. Recarga la página e inténtalo de nuevo.");
    }
  },

  signIn: async function(email, password) {
    if (isFirebaseReal) {
      const userCredential = await signInWithEmailAndPassword(auth, email, password);
      return userCredential.user;
    } else {
      throw new Error("El servicio de autenticación no está disponible. Recarga la página e inténtalo de nuevo.");
    }
  },

  signOut: async function() {
    if (isFirebaseReal) {
      await signOut(auth);
    } else {
      AuthEngine.currentUser = null;
    }
  },

  resetPassword: async function(email) {
    if (!email) {
      throw new Error("Por favor, ingresa tu correo electrónico.");
    }
    const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
    if (!emailRegex.test(email)) {
      throw new Error("Por favor, ingresa una dirección de correo válida.");
    }

    if (isFirebaseReal) {
      await sendPasswordResetEmail(auth, email);
    } else {
      throw new Error("El servicio de autenticación no está disponible. Recarga la página e inténtalo de nuevo.");
    }
    return true;
  },

  changeUserPassword: async function(newPassword) {
    if (!newPassword || newPassword.trim().length < 6) {
      throw new Error("La nueva contraseña debe tener al menos 6 caracteres.");
    }
    const user = AuthEngine.getCurrentUser();
    if (!user) throw new Error("No hay una sesión activa de usuario.");

    if (isFirebaseReal && auth?.currentUser) {
      try {
        await updatePassword(auth.currentUser, newPassword.trim());
      } catch (err) {
        if (err.code === "auth/requires-recent-login") {
          await sendPasswordResetEmail(auth, user.email);
          throw new Error("Por seguridad, se envió un enlace a tu correo para restablecer la contraseña.");
        } else {
          throw err;
        }
      }
    } else {
      throw new Error("El servicio de autenticación no está disponible. Recarga la página e inténtalo de nuevo.");
    }
    return true;
  },

  getRegisteredUsersCount: async function() {
    if (isFirebaseReal && auth && auth.currentUser) {
      try {
        // Un solo documento contador (stats/community) en vez de leer TODA la colección de usuarios
        const statsSnap = await getDoc(doc(db, "stats", "community"));
        const total = statsSnap.exists() ? statsSnap.data().registeredUsers : null;
        if (typeof total === "number") {
          return Math.max(1, total);
        }
      } catch (e) {
        // Sin el documento contador se usa el valor de respaldo de abajo
      }
    }
    const users = JSON.parse(localStorage.getItem("simulated_users") || "[]");
    return Math.max(12, users.length + 8);
  }
};
window.AuthEngine = AuthEngine;

// --- DATOS DE LA CUENTA: LA NUBE ES LA COPIA OFICIAL; LOCALSTORAGE ES LA COPIA DEL DISPOSITIVO ---
// Un documento por cuenta: repertorios/{uid} = { repertorios (guardados), activo: { songs, context }, perfil, updatedAt }
const SyncEngine = {
  // Guarda (mezclando campos) los datos de la cuenta. Devuelve true solo si la nube confirmó el guardado.
  saveAccountData: async function(user, data) {
    if (!user || !isFirebaseReal) return false;
    try {
      await setDoc(doc(db, "repertorios", user.uid), { ...data, updatedAt: new Date().toISOString() }, { merge: true });
      return true;
    } catch (e) {
      console.warn("No se pudieron guardar los datos de la cuenta en Firestore:", e?.message || e);
      return false;
    }
  },

  // ok=false significa que no se pudo leer (sin conexión o sin permiso); ok=true con data=null, que la cuenta aún no tiene datos.
  loadAccountData: async function(user) {
    if (!user || !isFirebaseReal) return { ok: false, data: null };
    try {
      const docSnap = await getDoc(doc(db, "repertorios", user.uid));
      return { ok: true, data: docSnap.exists() ? docSnap.data() : null };
    } catch (e) {
      console.warn("No se pudieron cargar los datos de la cuenta de Firestore:", e?.message || e);
      return { ok: false, data: null };
    }
  }
};

window.getCurrentUser = () => {
  if (isFirebaseReal) {
    return auth?.currentUser || null;
  } else {
    return null;
  }
};

window.saveLocalAndCloudRepertorios = async function(repertoriosArray) {
  const now = Date.now();
  const previous = readLocalJSON("saved_repertorios", []);
  const before = new Map(previous.map((rep) => [rep.id, rep]));

  // Cada repertorio nuevo o modificado recibe su fecha de edición (sirve para decidir cuál versión gana entre dispositivos)
  const stamped = repertoriosArray.map((rep) => {
    const old = before.get(rep.id);
    const unchanged = old && stableStringify({ ...old, updatedAt: 0 }) === stableStringify({ ...rep, updatedAt: 0 });
    return unchanged ? { ...rep, updatedAt: old.updatedAt || 0 } : { ...rep, updatedAt: now };
  });

  // Los repertorios que ya no están se anotan como borrados, para que no reaparezcan desde otro dispositivo
  const stillThere = new Set(repertoriosArray.map((rep) => rep.id));
  const deleted = readLocalJSON(DELETED_REPS_KEY, {});
  previous.forEach((rep) => { if (!stillThere.has(rep.id)) deleted[rep.id] = now; });

  localStorage.setItem(DELETED_REPS_KEY, JSON.stringify(deleted));
  localStorage.setItem("saved_repertorios", JSON.stringify(stamped));
  scheduleAccountSync(300);
};
// uid de la cuenta a la que pertenecen los datos guardados en este dispositivo (sin valor = datos sin cuenta)
const DATA_OWNER_KEY = "voxdei_data_owner";
// { idDelRepertorio: fechaDeBorrado } para que un repertorio borrado no reaparezca desde otro dispositivo
const DELETED_REPS_KEY = "voxdei_deleted_repertorios";
// Estado de la última sincronización confirmada: { activeHash, activeTs }
const SYNC_BASE_KEY = "voxdei_sync_base";
const SYNC_DEBOUNCE_MS = 1500;
let accountSyncTimer = null;
let accountUnsubscribe = null;
let accountSyncQueue = Promise.resolve();

// Llave local del perfil de una cuenta (única definición)
function getProfileStorageKey(user) {
  if (!user) return "voxdei_user_profile_guest";
  return `voxdei_user_profile_${user.uid || user.email}`;
}

function readLocalJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) {
    return fallback;
  }
}

// Comparación de datos que no depende del orden de las llaves
function stableStringify(value) {
  return JSON.stringify(value ?? null, (key, val) => {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      return Object.keys(val).sort().reduce((acc, k) => { acc[k] = val[k]; return acc; }, {});
    }
    return val;
  });
}

function hashSongs(songs) {
  const text = stableStringify(songs || []);
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return String(hash);
}

// Único punto por donde cambia el repertorio activo: lo guarda, marca la hora del cambio y programa el envío a la nube
function setActiveRepertorio(songs) {
  localStorage.setItem("repertorio", JSON.stringify(songs));
  const context = window.getRepertorioContext();
  localStorage.setItem("repertorio_context", JSON.stringify({ ...context, lastModified: Date.now() }));
  scheduleAccountSync();
}

// Quita del dispositivo los datos de una cuenta
function clearLocalAccountData(user) {
  ["repertorio", "repertorio_context", "saved_repertorios", DATA_OWNER_KEY, DELETED_REPS_KEY, SYNC_BASE_KEY]
    .forEach((key) => localStorage.removeItem(key));
  if (user) localStorage.removeItem(getProfileStorageKey(user));
}

// Vuelve a dibujar todo lo que depende del repertorio (lista activa, guardados, etiquetas y botones de las canciones)
function refreshRepertorioViews() {
  try {
    renderizarRepertorio(readLocalJSON("repertorio", []));
    if (typeof window.renderizarRepertoriosGuardados === "function") window.renderizarRepertoriosGuardados();
    if (typeof window.renderRepertorioContext === "function") window.renderRepertorioContext();
    initSongButtons();
  } catch (e) {
    console.warn("No se pudo refrescar la vista del repertorio:", e?.message || e);
  }
}

// Mezcla lo que hay en la nube con lo que hay en este dispositivo y deja el resultado en el dispositivo.
//  - Repertorios guardados: por cada uno gana la edición más reciente; los borrados no vuelven.
//  - Repertorio activo: gana el último cambio; si ambos lados cambiaron, el que pierde queda en Guardados.
//  - Perfil: gana el editado más recientemente (empate: la nube).
function reconcileAccountData(user, cloud) {
  cloud = cloud || {};
  const now = Date.now();

  const deleted = {};
  [cloud.borrados || {}, readLocalJSON(DELETED_REPS_KEY, {})].forEach((source) => {
    Object.keys(source).forEach((id) => { deleted[id] = Math.max(deleted[id] || 0, Number(source[id]) || 0); });
  });

  const localSaved = readLocalJSON("saved_repertorios", []);
  const byId = new Map();
  const consider = (rep) => {
    if (!rep || rep.id === undefined || deleted[rep.id]) return;
    const current = byId.get(rep.id);
    if (!current || (rep.updatedAt || 0) > (current.updatedAt || 0)) byId.set(rep.id, rep);
  };
  (Array.isArray(cloud.repertorios) ? cloud.repertorios : []).forEach(consider);
  localSaved.forEach(consider);
  const mergedReps = [...byId.values()];

  const localSongs = readLocalJSON("repertorio", []);
  const localCtxStored = readLocalJSON("repertorio_context", null);
  const cloudSongs = Array.isArray(cloud.activo?.songs) ? cloud.activo.songs : [];
  const cloudCtx = cloud.activo?.context || null;
  const base = readLocalJSON(SYNC_BASE_KEY, null);
  const baseHash = base?.activeHash ?? hashSongs([]);
  const localHash = hashSongs(localSongs);
  const cloudHash = hashSongs(cloudSongs);
  const localDirty = localHash !== baseHash;
  const cloudChanged = cloudHash !== baseHash;

  // Si el repertorio cambió sin anotar la hora, se toma "ahora" como hora del cambio
  let localCtx = localCtxStored;
  let localTs = localCtx?.lastModified || 0;
  if (localDirty && localTs <= (base?.activeTs || 0)) {
    localTs = now;
    localCtx = { title: "Repertorio actual", isSaved: false, esquema: "ordinario", ...(localCtx || {}), lastModified: localTs };
  }
  const cloudTs = cloudCtx?.lastModified || 0;

  let activeSongs = localSongs;
  let activeCtx = localCtx;
  let recovered = null;
  if (localHash === cloudHash) {
    activeCtx = localTs > cloudTs ? localCtx : (cloudCtx || localCtx);
  } else if (localDirty && cloudChanged) {
    const localWins = localTs > cloudTs;
    activeSongs = localWins ? localSongs : cloudSongs;
    activeCtx = localWins ? localCtx : cloudCtx;
    const loser = localWins ? cloudSongs : localSongs;
    if (loser.length > 0) recovered = loser;
  } else if (cloudChanged) {
    activeSongs = cloudSongs;
    activeCtx = cloudCtx;
  }

  if (recovered && !mergedReps.some((rep) => hashSongs(rep.songs) === hashSongs(recovered))) {
    mergedReps.push({
      id: String(now),
      name: "Repertorio recuperado",
      songs: recovered,
      date: new Date().toLocaleDateString("es-ES", { day: "numeric", month: "short", year: "numeric" }),
      updatedAt: now
    });
  }
  const idNumber = (rep) => parseInt(String(rep.id).replace(/\D/g, ""), 10) || 0;
  mergedReps.sort((a, b) => idNumber(b) - idNumber(a));

  const profileKey = getProfileStorageKey(user);
  const localProfile = readLocalJSON(profileKey, null);
  const cloudProfile = cloud.perfil || null;
  let profile = localProfile;
  if (cloudProfile && (!localProfile || (cloudProfile.updatedAt || 0) >= (localProfile.updatedAt || 0))) {
    profile = cloudProfile;
  }

  const localState = stableStringify({ saved: localSaved, songs: localSongs, ctx: localCtxStored, profile: localProfile, deleted: readLocalJSON(DELETED_REPS_KEY, {}) });
  const nextState = stableStringify({ saved: mergedReps, songs: activeSongs, ctx: activeCtx ?? null, profile: profile ?? null, deleted });
  const localChanged = localState !== nextState;
  if (localChanged) {
    localStorage.setItem("saved_repertorios", JSON.stringify(mergedReps));
    localStorage.setItem("repertorio", JSON.stringify(activeSongs));
    if (activeCtx) localStorage.setItem("repertorio_context", JSON.stringify(activeCtx));
    else localStorage.removeItem("repertorio_context");
    if (profile) localStorage.setItem(profileKey, JSON.stringify(profile));
    localStorage.setItem(DELETED_REPS_KEY, JSON.stringify(deleted));
  }

  const merged = { repertorios: mergedReps, activo: { songs: activeSongs, context: activeCtx ?? null }, borrados: deleted };
  if (profile) merged.perfil = profile;
  const cloudView = {
    repertorios: Array.isArray(cloud.repertorios) ? cloud.repertorios : [],
    activo: { songs: cloudSongs, context: cloudCtx },
    borrados: cloud.borrados || {}
  };
  if (cloud.perfil) cloudView.perfil = cloud.perfil;

  return {
    merged,
    localChanged,
    needsUpload: stableStringify(cloudView) !== stableStringify(merged),
    profileChanged: stableStringify(localProfile) !== stableStringify(profile ?? null),
    newBase: { activeHash: hashSongs(activeSongs), activeTs: activeCtx?.lastModified || 0 }
  };
}

// Las sincronizaciones se hacen de una en una para que no se pisen entre sí
function enqueueAccountSync(task) {
  const run = accountSyncQueue.then(task, task);
  accountSyncQueue = run.catch((err) => {
    // El error ya le llega a quien pidió la sincronización; aquí solo se mantiene viva la cola
  });
  return run;
}

async function applyCloudData(user, cloudData) {
  if (window.getCurrentUser()?.uid !== user.uid) return true; // la sesión ya no es esta
  const outcome = reconcileAccountData(user, cloudData);
  let ok = true;
  if (outcome.needsUpload) ok = await SyncEngine.saveAccountData(user, outcome.merged);
  if (ok) localStorage.setItem(SYNC_BASE_KEY, JSON.stringify(outcome.newBase));
  if (outcome.localChanged) refreshRepertorioViews();
  if (outcome.profileChanged && typeof window.renderUserProfile === "function") window.renderUserProfile(user);
  return ok;
}

// Lee la nube, mezcla y sube lo que falte. Devuelve true solo si todo quedó confirmado en la nube.
function syncAccountNow(user) {
  return enqueueAccountSync(async () => {
    const result = await SyncEngine.loadAccountData(user);
    if (!result.ok) return false;
    return applyCloudData(user, result.data);
  });
}

// Envío automático: se espera un momento por si siguen llegando cambios y luego se sincroniza una sola vez
function scheduleAccountSync(delay = SYNC_DEBOUNCE_MS) {
  if (!isFirebaseReal || !window.getCurrentUser()) return;
  clearTimeout(accountSyncTimer);
  accountSyncTimer = setTimeout(runScheduledAccountSync, delay);
}

async function runScheduledAccountSync() {
  accountSyncTimer = null;
  const user = window.getCurrentUser();
  if (!user || navigator.onLine === false) return; // sin conexión: se reintenta cuando vuelva
  try {
    if (!(await syncAccountNow(user))) scheduleAccountSync(20000);
  } catch (e) {
    scheduleAccountSync(20000);
  }
}

window.addEventListener("online", () => scheduleAccountSync(500));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && accountSyncTimer) {
    clearTimeout(accountSyncTimer);
    runScheduledAccountSync();
  }
});

// Cambios en vivo: lo que se modifique en otro dispositivo llega a este sin recargar
function startAccountListener(user) {
  stopAccountSync();
  if (!user || !isFirebaseReal) return;
  accountUnsubscribe = onSnapshot(doc(db, "repertorios", user.uid), (snap) => {
    if (snap.metadata?.hasPendingWrites || !snap.exists()) return; // eco de nuestro propio guardado
    enqueueAccountSync(() => applyCloudData(user, snap.data()));
  }, (err) => {
    console.warn("La sincronización en vivo no está disponible:", err?.message || err);
  });
}

function stopAccountSync() {
  clearTimeout(accountSyncTimer);
  accountSyncTimer = null;
  if (accountUnsubscribe) {
    accountUnsubscribe();
    accountUnsubscribe = null;
  }
}

// Al iniciar sesión: se descartan datos de otra cuenta, se sincroniza y se activan los cambios en vivo
window.syncLocalAndCloudOnLogin = async function(user) {
  if (!user) return;
  try {
    const owner = localStorage.getItem(DATA_OWNER_KEY);
    if (owner && owner !== user.uid) {
      clearLocalAccountData({ uid: owner });
      refreshRepertorioViews();
    }
    localStorage.setItem(DATA_OWNER_KEY, user.uid);
    await syncAccountNow(user);
    startAccountListener(user);
  } catch (e) {
    console.warn("No se pudo sincronizar la cuenta al iniciar sesión:", e?.message || e);
  }
};

/* ========================
   1. ENCABEZADO Y NAVEGACIÓN SPA
======================== */
/* ========================
   AUDIO PLAYER LOGIC
======================== */
let currentAudio = null;
let currentAudioBtn = null;

const SVG_PLAY = `<svg viewBox="0 0 24 24" fill="currentColor" width="24" height="24" style="display: block;"><path d="M8 5v14l11-7z"/></svg>`;
const SVG_PAUSE = `<svg viewBox="0 0 24 24" fill="currentColor" width="24" height="24" style="display: block;"><path d="M6 5h3v14H6V5zm9 0h3v14h-3V5z"/></svg>`;

// Iconos para el menú lateral
const SVG_SUN = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>`;
const SVG_MOON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;
const SVG_MUSIC = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;
const SVG_MUSIC_OFF = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><line x1="2" y1="2" x2="22" y2="22"/><path d="M9 13V5l12-2v5"/><path d="M9 18v-1"/><circle cx="6" cy="18" r="3"/><path d="M18 16a3 3 0 0 0-3-3"/></svg>`;

function updateIcon(el, iconName) {
    if (!el) return;
    el.innerHTML = `<i data-lucide="${iconName}"></i>`;
    if (window.lucide) {
        window.lucide.createIcons();
    }
}

window.isYouTubeUrl = function(url) {
    if (!url || typeof url !== "string") return false;
    const lower = url.toLowerCase().trim();
    return lower.includes("youtube.com") || lower.includes("youtu.be");
};

window.toggleAudio = function(url, btn) {
    const audioProgress = document.getElementById("audioProgress");
    const audioTime = document.getElementById("audioTime");

    function formatTime(seconds) {
        const min = Math.floor(seconds / 60);
        const sec = Math.floor(seconds % 60);
        return `${min}:${sec < 10 ? '0' : ''}${sec}`;
    }

    // Si ya hay un audio cargado y es el mismo URL
        if (currentAudio && currentAudio.dataset.url === url) {
        if (currentAudio.paused) {
            currentAudio.play();
            btn.classList.add("playing");
            if (btn.id === "btnToolAudio") btn.innerHTML = SVG_PAUSE;
            else updateIcon(btn, "pause");
        } else {
            currentAudio.pause();
            btn.classList.remove("playing");
            if (btn.id === "btnToolAudio") btn.innerHTML = SVG_PLAY;
            else updateIcon(btn, "play");
        }
    } else {
        // Si hay un audio diferente sonando, lo detenemos
        if (currentAudio) {
            currentAudio.pause();
            currentAudio.currentTime = 0;
            if (currentAudioBtn) {
                currentAudioBtn.classList.remove("playing");
                if (currentAudioBtn.id === "btnToolAudio") currentAudioBtn.innerHTML = SVG_PLAY;
                else updateIcon(currentAudioBtn, "play");
            }
        }
        
        // Creamos la nueva instancia
        currentAudio = new Audio(url);
        currentAudio.dataset.url = url; // Guardamos el URL para identificarlo
        currentAudioBtn = btn;
        
        currentAudio.play().catch(err => console.error("Error al reproducir audio:", err));
        btn.classList.add("playing");
        if (btn.id === "btnToolAudio") btn.innerHTML = SVG_PAUSE;
        else updateIcon(btn, "pause");
        
        currentAudio.onloadedmetadata = () => {
            if (audioProgress) audioProgress.max = currentAudio.duration;
        };

        currentAudio.ontimeupdate = () => {
            if (audioProgress) audioProgress.value = currentAudio.currentTime;
            if (audioTime) audioTime.textContent = formatTime(currentAudio.currentTime);
        };

        currentAudio.onended = () => {
            btn.classList.remove("playing");
            updateIcon(btn, "play");
            if (audioProgress) audioProgress.value = 0;
            if (audioTime) audioTime.textContent = "0:00";
            currentAudio = null;
            currentAudioBtn = null;
        };
    }
};

const menuBtn = document.getElementById("menuBtn");
const sidebar = document.getElementById("sidebar");
const sidebarClose = document.getElementById("sidebarClose");
const overlay = document.getElementById("overlay");
const topbar = document.querySelector(".topbar");

// Vistas
const viewHome = document.getElementById("view-home");
const viewRepertorio = document.getElementById("view-repertorio");
const navInicio = document.getElementById("nav-inicio");
const navRepertorio = document.getElementById("nav-repertorio");

function closeSidebar() {
  sidebar?.classList.remove("active");
  overlay?.classList.remove("active");
  sidebar?.setAttribute("aria-hidden", "true");
  topbar?.classList.remove("hidden");
}

function updateHeaderNavButton(view) {
  const headerHomeBtn = document.getElementById("headerHomeBtn");
  const headerRepertorioBtn = document.getElementById("headerRepertorioBtn") || document.getElementById("homeBtn");
  const headerIndiceBtn = document.getElementById("headerIndiceBtn");

  if (headerHomeBtn) {
    if (view === "home") {
      headerHomeBtn.classList.add("active");
    } else {
      headerHomeBtn.classList.remove("active");
    }
  }

  if (headerRepertorioBtn) {
    if (view === "repertorio") {
      headerRepertorioBtn.classList.add("active");
    } else {
      headerRepertorioBtn.classList.remove("active");
    }
  }

  if (headerIndiceBtn) {
    if (view === "indice") {
      headerIndiceBtn.classList.add("active");
    } else {
      headerIndiceBtn.classList.remove("active");
    }
  }

  if (window.lucide && typeof window.lucide.createIcons === "function") {
    window.lucide.createIcons();
  }
}

function switchView(view) {
  const viewHome = document.getElementById("view-home");
  const viewRepertorio = document.getElementById("view-repertorio");
  const viewProfile = document.getElementById("view-profile");
  const viewIndice = document.getElementById("view-indice");
  const navInicio = document.getElementById("nav-inicio");
  const navRepertorio = document.getElementById("nav-repertorio");
  const navIndiceBtn = document.getElementById("nav-indice-btn");
  const navAuth = document.getElementById("nav-auth");

  // Cerrar popups de letras o cuadernos si estuvieran abiertos al cambiar de vista
  if (typeof window.cerrarLetra === "function") {
    window.cerrarLetra();
  } else {
    document.getElementById("popupLetra")?.classList.remove("active");
  }
  const songNotesModal = document.getElementById("songNotesModal");
  if (songNotesModal) {
    songNotesModal.classList.remove("active");
    songNotesModal.style.display = "none";
  }

  if (view === "home") {
    if (viewHome) viewHome.style.display = "block";
    if (viewRepertorio) viewRepertorio.style.display = "none";
    if (viewProfile) viewProfile.style.display = "none";
    if (viewIndice) viewIndice.style.display = "none";
    navInicio?.classList.add("active");
    navRepertorio?.classList.remove("active");
    navIndiceBtn?.classList.remove("active");
    navAuth?.classList.remove("active");
    if (typeof window.updateAllRepertoireButtons === "function") {
      window.updateAllRepertoireButtons();
    }
  } else if (view === "repertorio") {
    if (viewHome) viewHome.style.display = "none";
    if (viewRepertorio) viewRepertorio.style.display = "block";
    if (viewProfile) viewProfile.style.display = "none";
    if (viewIndice) viewIndice.style.display = "none";
    navInicio?.classList.remove("active");
    navRepertorio?.classList.add("active");
    navIndiceBtn?.classList.remove("active");
    navAuth?.classList.remove("active");
    renderizarRepertorio(JSON.parse(localStorage.getItem("repertorio")) || []);
    if (window.renderizarRepertoriosGuardados) {
      window.renderizarRepertoriosGuardados();
    }
    if (window.renderRepertorioContext) {
      window.renderRepertorioContext();
    }
  } else if (view === "profile") {
    if (viewHome) viewHome.style.display = "none";
    if (viewRepertorio) viewRepertorio.style.display = "none";
    if (viewProfile) viewProfile.style.display = "block";
    if (viewIndice) viewIndice.style.display = "none";
    navInicio?.classList.remove("active");
    navRepertorio?.classList.remove("active");
    navIndiceBtn?.classList.remove("active");
    navAuth?.classList.add("active");

    const user = AuthEngine.getCurrentUser();
    if (user && typeof window.renderUserProfile === "function") {
      window.renderUserProfile(user);
    } else if (typeof window.showLoggedOutUI === "function") {
      window.showLoggedOutUI();
    }
    if (window.lucide) window.lucide.createIcons();
  } else if (view === "indice") {
    if (viewHome) viewHome.style.display = "none";
    if (viewRepertorio) viewRepertorio.style.display = "none";
    if (viewProfile) viewProfile.style.display = "none";
    if (viewIndice) viewIndice.style.display = "block";
    navInicio?.classList.remove("active");
    navRepertorio?.classList.remove("active");
    navIndiceBtn?.classList.add("active");
    navAuth?.classList.remove("active");

    if (typeof window.renderizarSeccionIndice === "function") {
      window.renderizarSeccionIndice();
    }
    if (window.lucide) window.lucide.createIcons();
  }
  closeSidebar();
  updateHeaderNavButton(view);
  updateMobileBottomNav(view);
  
  window.scrollTo({ top: 0, behavior: "smooth" });
}
window.switchView = switchView;

function updateMobileBottomNav(activeKey) {
  const items = {
    home: document.getElementById("btnBottomNavInicio"),
    indice: document.getElementById("btnBottomNavIndice"),
    repertorio: document.getElementById("btnBottomNavRepertorio"),
    profile: document.getElementById("btnBottomNavConfig")
  };
  Object.values(items).forEach(btn => btn?.classList.remove("active"));
  if (items[activeKey]) {
    items[activeKey].classList.add("active");
  }
}
window.updateMobileBottomNav = updateMobileBottomNav;

menuBtn?.addEventListener("click", () => {
  sidebar?.classList.add("active");
  overlay?.classList.add("active");
  sidebar?.setAttribute("aria-hidden", "false");
  topbar?.classList.add("hidden");
});

sidebarClose?.addEventListener("click", closeSidebar);
overlay?.addEventListener("click", closeSidebar);

// 1. Botón Inicio en el encabezado
document.getElementById("headerHomeBtn")?.addEventListener("click", (e) => {
  e.preventDefault();
  closeSidebar();
  switchView("home");
});

// 2. Botón Mi Repertorio en el encabezado
const headerRepBtn = document.getElementById("headerRepertorioBtn") || document.getElementById("homeBtn");
headerRepBtn?.addEventListener("click", (e) => {
  e.preventDefault();
  closeSidebar();
  switchView("repertorio");
});

// 3. Botón Índice en el encabezado
const headerIndiceBtn = document.getElementById("headerIndiceBtn");
headerIndiceBtn?.addEventListener("click", (e) => {
  e.preventDefault();
  closeSidebar();
  switchView("indice");
});

updateHeaderNavButton("home");
document.querySelectorAll(".logo-left, .logo-right, .logo-header, .sidebar-brand-mini").forEach(el => {
  el.addEventListener("click", () => switchView("home"));
});
navInicio?.addEventListener("click", (e) => { e.preventDefault(); switchView("home"); });
navRepertorio?.addEventListener("click", (e) => { e.preventDefault(); switchView("repertorio"); });

// Botón Índice en el menú lateral (100% operativo a sección completa)
document.getElementById("nav-indice-btn")?.addEventListener("click", (e) => {
  e.preventDefault();
  closeSidebar();
  switchView("indice");
});

// Botón Configuración en el menú lateral
document.getElementById("nav-config")?.addEventListener("click", (e) => {
  e.preventDefault();
  closeSidebar();
  switchView("profile");
  const settingsSec = document.getElementById("profileSettingsSec");
  if (settingsSec) {
    settingsSec.scrollIntoView({ behavior: "smooth", block: "start" });
  }
});

// ==========================================
// BARRA DE NAVEGACIÓN INFERIOR PARA MÓVILES (BOTTOM NAV)
// ==========================================
document.getElementById("btnBottomNavInicio")?.addEventListener("click", (e) => {
  e.preventDefault();
  closeSidebar();
  switchView("home");

  // Reset completo de búsqueda
  const sInput = document.getElementById("searchInput");
  if (sInput) sInput.value = "";
  const btnClear = document.getElementById("btnClearSearchInput");
  if (btnClear) btnClear.style.display = "none";

  // Reset a categoría 'todos'
  if (typeof window.filterByCategory === "function") {
    window.filterByCategory("todos");
  }
  document.querySelectorAll(".category-btn").forEach(b => b.classList.remove("active"));
  document.querySelector('.category-btn[data-category="todos"]')?.classList.add("active");

  window.scrollTo({ top: 0, behavior: "smooth" });
  updateMobileBottomNav("home");
});

document.getElementById("btnBottomNavIndice")?.addEventListener("click", (e) => {
  e.preventDefault();
  closeSidebar();
  switchView("indice");
});

document.getElementById("btnBottomNavRepertorio")?.addEventListener("click", (e) => {
  e.preventDefault();
  closeSidebar();
  switchView("repertorio");
  window.scrollTo({ top: 0, behavior: "smooth" });
  updateMobileBottomNav("repertorio");
});

document.getElementById("btnBottomNavConfig")?.addEventListener("click", (e) => {
  e.preventDefault();
  closeSidebar();
  switchView("profile");
  window.scrollTo({ top: 0, behavior: "smooth" });
  updateMobileBottomNav("profile");
});

// Botón Nueva Canción en la parte inferior del menú lateral (Exclusivo Administrador)
document.getElementById("btnSidebarNewSong")?.addEventListener("click", () => {
  closeSidebar();
  if (typeof window.isCurrentUserEditor === "function" && !window.isCurrentUserEditor()) {
    showToast("Acceso exclusivo para administradores.", "warning");
    return;
  }
  if (typeof window.openNewSongSheet === "function") {
    window.openNewSongSheet();
  } else if (typeof window.openSongEditorModal === "function") {
    window.openSongEditorModal(null);
  }
});

// Botón Enviar mensaje / Sugerencias abajo de todo en el menú lateral
document.getElementById("btnSidebarFeedback")?.addEventListener("click", () => {
  closeSidebar();
  const feedbackModal = document.getElementById("feedbackModal");
  if (feedbackModal) {
    feedbackModal.classList.add("active");
  }
});

const toggleSubmenu = document.getElementById("toggleSubmenu");
const submenu = document.getElementById("submenu");
toggleSubmenu?.addEventListener("click", e => {
  e.preventDefault();
  submenu?.classList.toggle("open");
});


/* ========================
   3. BARRA DE BÚSQUEDA
======================== */
const searchInput = document.getElementById("searchInput");
const searchRepertorioInput = document.getElementById("searchRepertorioInput");
let lastUserCategory = "todos";

function initSearch() {
  let currentSearchFilter = "all"; // title, author, lyrics, category, all

  if (searchInput) {
    searchInput.addEventListener("focus", (e) => {
      // En celulares, desplazar la pantalla suavemente para que todo se deslice hacia arriba,
      // dejando la barra de búsqueda justo debajo del topbar, sin recortar, deformar, ni achicar nada del inicio.
      if (window.innerWidth <= 768) {
        setTimeout(() => {
          const searchBarSec = document.querySelector(".search-bar");
          if (searchBarSec) {
            const topbar = document.querySelector(".topbar");
            const topbarHeight = topbar ? topbar.offsetHeight : 75;
            const elementPosition = searchBarSec.getBoundingClientRect().top + window.pageYOffset;
            const offsetPosition = elementPosition - topbarHeight - 12; // Deja un espacio visual estético de 12px y evita que se tape
            
            window.scrollTo({
              top: offsetPosition,
              behavior: "smooth"
            });
          }
        }, 300); // Pequeño delay para esperar que el teclado virtual empiece a mostrarse
      }
    });

    searchInput.addEventListener("input", () => {
      // También re-scroll en inputs largos si es necesario para mantener la vista arriba
      if (window.innerWidth <= 768) {
        const searchBarSec = document.querySelector(".search-bar");
        if (searchBarSec) {
          const topbar = document.querySelector(".topbar");
          const topbarHeight = topbar ? topbar.offsetHeight : 75;
          const elementPosition = searchBarSec.getBoundingClientRect().top + window.pageYOffset;
          const offsetPosition = elementPosition - topbarHeight - 12;
          
          if (Math.abs(window.pageYOffset - offsetPosition) > 30) {
            window.scrollTo({
              top: offsetPosition,
              behavior: "smooth"
            });
          }
        }
      }
    });
  }

  // Desplegable de filtros de búsqueda (toggling show class)
  const toggleFiltersBtn = document.getElementById("toggleSearchFilters");
  const filtersContainer = document.querySelector(".search-filters-container");
  if (toggleFiltersBtn && filtersContainer) {
    toggleFiltersBtn.onclick = (e) => {
      e.preventDefault();
      const isShown = filtersContainer.classList.toggle("show");
      toggleFiltersBtn.classList.toggle("active", isShown);
    };
  }

  const filterButtons = document.querySelectorAll(".search-filter-btn");
  filterButtons.forEach(btn => {
    btn.onclick = (e) => {
      e.preventDefault();
      filterButtons.forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      currentSearchFilter = btn.dataset.filter || "title";
      
      // Forzar búsqueda con la nueva categoría de filtro
      if (searchInput) {
        searchInput.dispatchEvent(new Event("keyup"));
      }
    };
  });

  // Helpers para búsqueda mejorada
  const normalize = (str) => {
    if (!str) return "";
    return str.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  };

  const levenshtein = (a, b) => {
    const matrix = [];
    for (let i = 0; i <= b.length; i++) matrix[i] = [i];
    for (let j = 0; j <= a.length; j++) matrix[0][j] = j;
    for (let i = 1; i <= b.length; i++) {
      for (let j = 1; j <= a.length; j++) {
        if (b.charAt(i - 1) === a.charAt(j - 1)) {
          matrix[i][j] = matrix[i - 1][j - 1];
        } else {
          matrix[i][j] = Math.min(matrix[i - 1][j - 1] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j] + 1);
        }
      }
    }
    return matrix[b.length][a.length];
  };

  // Mapeo de categorías y alias para búsqueda integral
  const catMap = {
    "Entrada": "Entrada", 
    "Penitencial": "Penitencial piedad perdon kyrie", 
    "Gloria": "Gloria",
    "Aclamacion": "Aclamación aleluya honor", 
    "Ofertorio": "Ofertorio ofrenda", 
    "Santo": "Santo",
    "PadreNuestro": "Padre Nuestro padre", 
    "Cordero": "Cordero paz", 
    "Comunión": "Comunión",
    "AdoracionMeditacion": "Adoración y Meditación adoracion meditacion", 
    "EnvioSalida": "Salida y Envío salida envio",
    "Marianos": "Marianos mariano maria", 
    "Salesianos": "Salesianos salesiano don bosco", 
    "Cuaresma": "Cuaresma",
    "Pascua": "Pascua resurreccion", 
    "EspirituSanto": "Espíritu Santo espiritu pentecostes",
    "Adviento": "Adviento y Navidad adviento navidad", 
    "HimnosSalmos": "Himnos y Salmos himnos salmos salmo himno",
    "Contemporáneo": "Contemporáneo"
  };

  const matchWord = (qWord, nTitle, nLyrics, nAuthor, nCategory, titleWords, lyricsWordSet, lyricsWords, songAllWords, allSearchableWords) => {
    // Si el filtro es "all" o no hay filtro restrictivo, busca simultáneamente en título, autor, letra y categoría
    if (!currentSearchFilter || currentSearchFilter === "all") {
      if (nTitle.includes(qWord)) return { matched: true, field: 'title' };
      if (nAuthor.includes(qWord)) return { matched: true, field: 'author' };
      if (nCategory.includes(qWord)) return { matched: true, field: 'category' };
      if (lyricsWordSet.has(qWord) || nLyrics.includes(qWord)) return { matched: true, field: 'lyrics' };
      
      if (qWord.length >= 3) {
        const fuzzyDetected = allSearchableWords.some(tWord => {
          if (Math.abs(tWord.length - qWord.length) > 2) return false;
          const dist = levenshtein(tWord, qWord);
          return dist <= (qWord.length > 5 ? 2 : 1);
        });
        if (fuzzyDetected) return { matched: true, field: 'fuzzy' };
      }
      return { matched: false };
    }

    if (currentSearchFilter === "title") {
      if (nTitle.includes(qWord)) return { matched: true, field: 'title' };
      if (qWord.length >= 3) {
        const fuzzyDetected = titleWords.some(tWord => {
          if (Math.abs(tWord.length - qWord.length) > 2) return false;
          const dist = levenshtein(tWord, qWord);
          return dist <= (qWord.length > 5 ? 2 : 1);
        });
        if (fuzzyDetected) return { matched: true, field: 'fuzzy' };
      }
      return { matched: false };
    }
    
    if (currentSearchFilter === "author") {
      if (nAuthor.includes(qWord)) return { matched: true, field: 'author' };
      const authorWords = nAuthor.split(/[\s,.\-!¡?¿]+/);
      if (qWord.length >= 3) {
        const fuzzyDetected = authorWords.some(aWord => {
          if (Math.abs(aWord.length - qWord.length) > 2) return false;
          const dist = levenshtein(aWord, qWord);
          return dist <= (qWord.length > 5 ? 2 : 1);
        });
        if (fuzzyDetected) return { matched: true, field: 'fuzzy' };
      }
      return { matched: false };
    }

    if (currentSearchFilter === "category") {
      if (nCategory.includes(qWord)) return { matched: true, field: 'category' };
      const categoryWords = nCategory.split(/[\s,.\-!¡?¿]+/);
      if (qWord.length >= 3) {
        const fuzzyDetected = categoryWords.some(cWord => {
          if (Math.abs(cWord.length - qWord.length) > 2) return false;
          const dist = levenshtein(cWord, qWord);
          return dist <= (qWord.length > 5 ? 2 : 1);
        });
        if (fuzzyDetected) return { matched: true, field: 'fuzzy' };
      }
      return { matched: false };
    }

    if (currentSearchFilter === "lyrics") {
      if (lyricsWordSet.has(qWord) || nLyrics.includes(qWord)) return { matched: true, field: 'lyrics' };
      if (qWord.length >= 3) {
        const fuzzyDetected = lyricsWords.some(lWord => {
          if (Math.abs(lWord.length - qWord.length) > 2) return false;
          const dist = levenshtein(lWord, qWord);
          return dist <= (qWord.length > 5 ? 2 : 1);
        });
        if (fuzzyDetected) return { matched: true, field: 'fuzzy' };
      }
      return { matched: false };
    }

    // Fallback por seguridad
    if (nTitle.includes(qWord)) return { matched: true, field: 'title' };
    if (nAuthor.includes(qWord)) return { matched: true, field: 'author' };
    if (nCategory.includes(qWord)) return { matched: true, field: 'category' };
    if (lyricsWordSet.has(qWord) || nLyrics.includes(qWord)) return { matched: true, field: 'lyrics' };
    
    if (qWord.length >= 3) {
      const fuzzyDetected = allSearchableWords.some(tWord => {
        if (Math.abs(tWord.length - qWord.length) > 2) return false;
        const dist = levenshtein(tWord, qWord);
        return dist <= (qWord.length > 5 ? 2 : 1);
      });
      if (fuzzyDetected) return { matched: true, field: 'fuzzy' };
    }
    return { matched: false };
  };

  const calculateSongScore = (song, query) => {
    const rawTitle = song.querySelector(".song-row-title, h2")?.textContent || "";
    const rawAuthor = song.querySelector(".autor, .song-row-subtitle")?.textContent || "";
    const nTitle = normalize(rawTitle);
    const nLyrics = normalize(song.querySelector(".lyrics, .lyrics1, .lyrics-hidden")?.textContent || "");
    const categoryId = song.dataset.category || "";
    const categoryName = catMap[categoryId] || categoryId;
    const songType = song.dataset.type || "";
    const nCategory = normalize(categoryName + " " + songType);
    const nAuthor = normalize(rawAuthor);

    const nQuery = normalize(query);
    if (!nQuery) return { score: 0, hasTitleMatch: false, hasAuthorMatch: false };

    const queryWords = nQuery.split(/\s+/);
    const titleWords = nTitle.split(/[\s,.\-!¡?¿]+/);
    const lyricsWords = nLyrics.split(/[\s,.\-!¡?¿]+/);
    const lyricsWordSet = new Set(lyricsWords);

    const songAllWords = [...titleWords, ...nAuthor.split(/[\s,.\-!¡?¿]+/), ...nCategory.split(/[\s,.\-!¡?¿]+/)];
    const allSearchableWords = [...songAllWords, ...lyricsWords];

    let allMatched = true;
    for (const qWord of queryWords) {
      const m = matchWord(qWord, nTitle, nLyrics, nAuthor, nCategory, titleWords, lyricsWordSet, lyricsWords, songAllWords, allSearchableWords);
      if (!m.matched) {
        allMatched = false;
        break;
      }
    }

    if (!allMatched) return { score: 0, hasTitleMatch: false, hasAuthorMatch: false };

    let score = 0;
    let hasTitleMatch = false;
    let hasAuthorMatch = false;

    // 1. TÍTULO (Prioridad Máxima - Tier 100,000+)
    if (nTitle === nQuery) {
      score += 200000;
      hasTitleMatch = true;
    } else if (nTitle.startsWith(nQuery)) {
      score += 150000;
      hasTitleMatch = true;
    } else if (nTitle.includes(nQuery)) {
      score += 120000;
      hasTitleMatch = true;
    }

    // Coincidencias palabra por palabra en título
    let titleMatchesCount = 0;
    queryWords.forEach(qWord => {
      if (titleWords.includes(qWord)) {
        titleMatchesCount++;
        hasTitleMatch = true;
      } else if (titleWords.some(t => t.includes(qWord))) {
        titleMatchesCount += 0.5;
        hasTitleMatch = true;
      }
    });
    score += titleMatchesCount * 25000;

    // 2. AUTOR (Segunda Instancia - Tier 20,000+)
    if (nAuthor === nQuery) {
      score += 40000;
      hasAuthorMatch = true;
    } else if (nAuthor.startsWith(nQuery)) {
      score += 30000;
      hasAuthorMatch = true;
    } else if (nAuthor.includes(nQuery)) {
      score += 25000;
      hasAuthorMatch = true;
    } else {
      const authorWords = nAuthor.split(/[\s,.\-!¡?¿]+/);
      let authorMatchesCount = 0;
      queryWords.forEach(qWord => {
        if (authorWords.includes(qWord)) {
          authorMatchesCount++;
          hasAuthorMatch = true;
        } else if (authorWords.some(a => a.includes(qWord))) {
          authorMatchesCount += 0.5;
          hasAuthorMatch = true;
        }
      });
      score += authorMatchesCount * 5000;
    }

    // 3. CATEGORÍA (Tercera Instancia - Tier 5,000+)
    let hasCategoryMatch = false;
    if (nCategory === nQuery) {
      score += 8000;
      hasCategoryMatch = true;
    } else if (nCategory.includes(nQuery)) {
      score += 5000;
      hasCategoryMatch = true;
    } else {
      queryWords.forEach(qWord => {
        if (nCategory.includes(qWord)) {
          hasCategoryMatch = true;
          score += 2000;
        }
      });
    }

    // 4. LETRA (Última Instancia - Tier < 2,000)
    if (nLyrics.includes(nQuery)) {
      score += 500;
    }

    // Coincidencias por palabra de letra
    let lyricsMatchesCount = 0;
    queryWords.forEach(qWord => {
      if (lyricsWordSet.has(qWord)) {
        lyricsMatchesCount++;
      } else if (lyricsWords.some(l => l.includes(qWord))) {
        lyricsMatchesCount += 0.5;
      }
    });
    score += lyricsMatchesCount * 20;

    return { score, hasTitleMatch, hasAuthorMatch, hasCategoryMatch };
  };

  // Función tradicional de coincidencia fuzzy (usada por otros componentes como repertorio)
  const fuzzyMatch = (text, query) => {
    const nText = normalize(text);
    const nQuery = normalize(query);
    if (!nQuery) return true;
    
    if (nText.includes(nQuery)) return true;

    const queryWords = nQuery.split(/\s+/);
    const textWords = nText.split(/[\s,.\-!¡?¿]+/);

    return queryWords.every(qWord => {
      if (qWord.length < 3) return textWords.some(tWord => tWord.includes(qWord));
      
      return textWords.some(tWord => {
        if (Math.abs(tWord.length - qWord.length) > 2) return false;
        if (tWord.includes(qWord)) return true;
        const dist = levenshtein(tWord, qWord);
        return dist <= (qWord.length > 5 ? 2 : 1);
      });
    });
  };

  const handleSearch = () => {
    const filter = searchInput ? searchInput.value : "";
    const categoryButtonsList = Array.from(document.querySelectorAll(".category-btn"));
    const clearBtn = document.getElementById("btnClearSearchInput");
    if (clearBtn) {
      clearBtn.style.display = filter.trim() ? "flex" : "none";
    }
    
    if (!filter.trim()) {
      // Restablecer el botón activo a la categoría seleccionada por el usuario (o "todos")
      const prevBtn = categoryButtonsList.find(b => (b.dataset.category || "").toLowerCase() === lastUserCategory.toLowerCase()) ||
                      categoryButtonsList.find(b => (b.dataset.category || "").toLowerCase() === "todos");
      
      if (prevBtn) {
        categoryButtonsList.forEach(btn => btn.classList.remove("active"));
        prevBtn.classList.add("active");
        centerCategoryButton(prevBtn);
      }

      const container = document.getElementById("songsContainer");
      if (container) {
        allSongs.forEach(song => container.appendChild(song));
      }
      
      filterByCategory(lastUserCategory);
      return;
    }

    const songsWithScore = allSongs.map(song => {
      const res = calculateSongScore(song, filter);
      return { 
        song, 
        score: res.score, 
        hasTitleMatch: res.hasTitleMatch, 
        hasAuthorMatch: res.hasAuthorMatch,
        hasCategoryMatch: res.hasCategoryMatch
      };
    });

    const matched = songsWithScore.filter(item => item.score > 0);
    
    let filteredSongsList = [];
    if (currentSearchFilter === "title") {
      filteredSongsList = matched.filter(item => item.hasTitleMatch);
    } else if (currentSearchFilter === "author") {
      filteredSongsList = matched.filter(item => item.hasAuthorMatch);
    } else if (currentSearchFilter === "category") {
      filteredSongsList = matched.filter(item => item.hasCategoryMatch);
    } else {
      // De lo contrario (ej. "all", "letra" o sin filtro), permitimos cualquier coincidencia con puntuación positiva
      filteredSongsList = matched;
    }

    if (filteredSongsList.length === 0 && matched.length > 0) {
      filteredSongsList = matched;
    }

    filteredSongsList.sort((a, b) => b.score - a.score);

    const sortedSongs = filteredSongsList.map(item => item.song);

    // AL BUSCAR LA CANCIÓN, MARCAR ARRIBA EN EL CARRUSEL LA CATEGORÍA EN DONDE ESTÁ
    if (sortedSongs.length > 0) {
      const targetCat = (sortedSongs[0].dataset.category || "").toLowerCase().trim()
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "");

      if (targetCat) {
        const matchBtn = categoryButtonsList.find(b => {
          const bCat = (b.dataset.category || "").toLowerCase().trim()
            .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
          return bCat === targetCat;
        });

        if (matchBtn) {
          categoryButtonsList.forEach(btn => btn.classList.remove("active"));
          matchBtn.classList.add("active");
          centerCategoryButton(matchBtn);
        }
      }
    }

    const container = document.getElementById("songsContainer");
    if (container) {
      container.classList.remove("category-filtered");
      sortedSongs.forEach(song => container.appendChild(song));
    }
    const sectionTitle = document.getElementById("songsSectionTitle");
    if (sectionTitle) {
      sectionTitle.textContent = "Resultados de búsqueda";
    }

    filteredSongs = sortedSongs;
    currentPage = 1;
    showPage(currentPage);
  };

  searchInput?.addEventListener("keyup", handleSearch);
  searchInput?.addEventListener("input", handleSearch);

  const clearSearchBtn = document.getElementById("btnClearSearchInput");
  if (clearSearchBtn) {
    clearSearchBtn.addEventListener("click", () => {
      if (searchInput) {
        searchInput.value = "";
        searchInput.focus();
      }
      handleSearch();
    });
  }

  const clearSearchRepBtn = document.getElementById("btnClearSearchRepInput");
  if (searchRepertorioInput) {
    searchRepertorioInput.addEventListener("input", (e) => {
      const filter = e.target.value;
      if (clearSearchRepBtn) {
        clearSearchRepBtn.style.display = filter.trim() ? "flex" : "none";
      }
      let rep = JSON.parse(localStorage.getItem("repertorio")) || [];
      if (!filter.trim()) {
        renderizarRepertorio(rep, false);
      } else {
        const filtrado = rep.filter(song => {
          const searchableText = `${song.title} ${song.author || ""} ${song.type || ""}`;
          return fuzzyMatch(searchableText, filter);
        });
        renderizarRepertorio(filtrado, true);
      }
    });

    if (clearSearchRepBtn) {
      clearSearchRepBtn.addEventListener("click", () => {
        searchRepertorioInput.value = "";
        clearSearchRepBtn.style.display = "none";
        searchRepertorioInput.focus();
        let rep = JSON.parse(localStorage.getItem("repertorio")) || [];
        renderizarRepertorio(rep, false);
      });
    }
  }
}

/* ========================
   4. FILTRO POR CATEGORÍAS
======================== */
function centerCategoryButton(button) {
  if (!button) return;
  const container = document.getElementById("catScroll");
  if (!container) return;
  const containerWidth = container.clientWidth;
  const buttonLeft = button.offsetLeft;
  const buttonWidth = button.offsetWidth;
  const targetScrollLeft = buttonLeft - (containerWidth / 2) + (buttonWidth / 2);
  container.scrollTo({
    left: Math.max(0, targetScrollLeft),
    behavior: "smooth"
  });
}
window.centerCategoryButton = centerCategoryButton;

function scrollToCategoryHeader() {
  const searchBarSec = document.querySelector(".search-bar");
  if (!searchBarSec) return;
  const topbar = document.querySelector(".topbar");
  const topbarHeight = topbar ? topbar.offsetHeight : 75;
  const elementPosition = searchBarSec.getBoundingClientRect().top + window.pageYOffset;
  const offsetPosition = Math.max(0, elementPosition - topbarHeight - 8);

  window.scrollTo({
    top: offsetPosition,
    behavior: "smooth"
  });
}
window.scrollToCategoryHeader = scrollToCategoryHeader;

const categoryButtons = document.querySelectorAll(".category-btn");
categoryButtons.forEach(button => {
  button.addEventListener("click", () => {
    // 1. Borrar automáticamente la barra de búsqueda y ocultar el botón 'X'
    if (searchInput) {
      searchInput.value = "";
    }
    const clearBtn = document.getElementById("btnClearSearchInput");
    if (clearBtn) {
      clearBtn.style.display = "none";
    }

    // 2. Marcar visualmente la categoría seleccionada
    categoryButtons.forEach(btn => btn.classList.remove("active"));
    button.classList.add("active");
    centerCategoryButton(button);

    // 3. Obtener la categoría y guardarla
    const selectedCategory = button.dataset.category?.toLowerCase() || "todos";
    lastUserCategory = selectedCategory;

    // 4. Ir a vista de inicio si estaba en otra
    if (viewHome && viewHome.style.display === "none") switchView("home");

    // 5. Cargar las canciones originales de la categoría seleccionada
    filterByCategory(selectedCategory);
    scrollToCategoryHeader();
  });
});

/* ========================
   DESLIZAMIENTO ENTRE CATEGORÍAS (SWIPE TÁCTIL)
======================== */
(function setupCategorySwipe() {
  const songsContainer = document.getElementById("songsContainer") || document.getElementById("viewHome");
  if (!songsContainer) return;

  let touchStartX = 0;
  let touchStartY = 0;
  let touchEndX = 0;
  let touchEndY = 0;
  let isIgnored = false;

  songsContainer.addEventListener("touchstart", (e) => {
    if (e.touches.length === 1) {
      if (e.target.closest("input, textarea, select, audio, .audio-player, .volume-slider, .seekbar, button")) {
        isIgnored = true;
        return;
      }
      isIgnored = false;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      touchEndX = touchStartX;
      touchEndY = touchStartY;
    }
  }, { passive: true });

  songsContainer.addEventListener("touchmove", (e) => {
    if (!isIgnored && e.touches.length === 1) {
      touchEndX = e.touches[0].clientX;
      touchEndY = e.touches[0].clientY;
    }
  }, { passive: true });

  songsContainer.addEventListener("touchend", () => {
    if (isIgnored) return;
    const viewHome = document.getElementById("viewHome");
    if (viewHome && viewHome.style.display === "none") return;
    if (document.querySelector(".modal.active, .popup.active")) return;

    const deltaX = touchEndX - touchStartX;
    const deltaY = touchEndY - touchStartY;

    if (Math.abs(deltaX) > 60 && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
      const activeBtn = document.querySelector(".category-btn.active");
      if (!activeBtn) return;

      const currentCategory = activeBtn.dataset.category?.toLowerCase();
      if (currentCategory === "todos") return;

      const categoryButtonsList = Array.from(document.querySelectorAll(".category-btn"));
      const currentIndex = categoryButtonsList.indexOf(activeBtn);

      if (currentIndex === -1) return;

      if (deltaX < 0) {
        // Deslizar a la izquierda -> Siguiente categoría
        if (currentIndex + 1 < categoryButtonsList.length) {
          const nextBtn = categoryButtonsList[currentIndex + 1];
          nextBtn.click();
        }
      } else {
        // Deslizar a la derecha -> Categoría anterior
        if (currentIndex - 1 >= 0) {
          const prevBtn = categoryButtonsList[currentIndex - 1];
          const prevCategory = prevBtn.dataset.category?.toLowerCase();
          if (prevCategory !== "todos") {
            prevBtn.click();
          }
        }
      }
    }
  });
})();

const catScroll = document.getElementById("catScroll");
const catLeft = document.getElementById("catLeftBtn");
const catRight = document.getElementById("catRightBtn");

if (catScroll && catLeft && catRight) {
  const scrollAmount = 250;
  function updateCategoryArrows() {
    catLeft.classList.toggle("disabled", catScroll.scrollLeft <= 0);
    const atEnd = catScroll.scrollLeft + catScroll.clientWidth >= catScroll.scrollWidth - 2;
    catRight.classList.toggle("disabled", atEnd);
  }
  catLeft.addEventListener("click", () => {
    catScroll.scrollBy({ left: -scrollAmount, behavior: "smooth" });
    setTimeout(updateCategoryArrows, 300);
  });
  catRight.addEventListener("click", () => {
    catScroll.scrollBy({ left: scrollAmount, behavior: "smooth" });
    setTimeout(updateCategoryArrows, 300);
  });
  catScroll.addEventListener("scroll", updateCategoryArrows);
  updateCategoryArrows();
}

/* ========================
   5. CATEGORÍAS DEL SUBMENÚ (AHORA ÍNDICE)
======================== */
document.querySelectorAll("#submenu a, #submenu li a").forEach(link => {
  link.addEventListener("click", e => {
    e.preventDefault();
    const category = link.dataset.category || link.textContent.trim();
    window.abrirIndice(category);
    closeSidebar();
  });
});

/* ========================
   6. PAGINACIÓN INTELIGENTE
======================== */
const songsPerPage = 5;
let currentPage = 1;
let allSongs = [];
let filteredSongs = [];
let currentCategory = "todos";
window.userManualSortActive = false;

window.shuffleSongs = function(array) {
  if (!Array.isArray(array)) return array;
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const temp = array[i];
    array[i] = array[j];
    array[j] = temp;
  }
  return array;
};

function renderPagination() {
  const paginationContainer = document.getElementById("pagination");
  if (!paginationContainer) return;
  paginationContainer.innerHTML = "";

  // REGLA: La paginación es EXCLUSIVA de la categoría "todos".
  // En las demás categorías (Entrada, Penitencial, Ofertorio, etc.), se muestran todas las canciones y no hay paginación.
  if (currentCategory !== "todos") {
    return;
  }

  const isSearchActive = searchInput && searchInput.value.trim() !== "";
  const list = isSearchActive ? filteredSongs : allSongs;
  const totalPages = Math.ceil(list.length / songsPerPage);
  if (totalPages <= 1) return;

  const blockSize = 5;
  const currentBlock = Math.floor((currentPage - 1) / blockSize);
  const startPage = currentBlock * blockSize + 1;
  const endPage = Math.min(totalPages, startPage + blockSize - 1);

  const btnPrev5 = document.createElement("button");
  btnPrev5.innerHTML = "«";
  btnPrev5.className = "nav-btn";
  btnPrev5.title = "Retroceder bloque (5 páginas)";
  btnPrev5.disabled = startPage <= 1;
  btnPrev5.onclick = () => { 
    showPage(Math.max(1, startPage - blockSize)); 
    containerScrollTop();
  };
  paginationContainer.appendChild(btnPrev5);

  const btnPrev1 = document.createElement("button");
  btnPrev1.innerHTML = "‹";
  btnPrev1.className = "nav-btn";
  btnPrev1.title = "Página anterior";
  btnPrev1.disabled = currentPage <= 1;
  btnPrev1.onclick = () => { 
    showPage(Math.max(1, currentPage - 1)); 
    containerScrollTop();
  };
  paginationContainer.appendChild(btnPrev1);

  for (let i = startPage; i <= endPage; i++) {
    const btn = document.createElement("button");
    btn.textContent = i;
    btn.title = `Página ${i}`;
    if (i === currentPage) btn.classList.add("active");
    btn.onclick = () => {
      showPage(i);
      containerScrollTop();
    };
    paginationContainer.appendChild(btn);
  }

  const btnNext1 = document.createElement("button");
  btnNext1.innerHTML = "›";
  btnNext1.className = "nav-btn";
  btnNext1.title = "Página siguiente";
  btnNext1.disabled = currentPage >= totalPages;
  btnNext1.onclick = () => { 
    showPage(Math.min(totalPages, currentPage + 1)); 
    containerScrollTop();
  };
  paginationContainer.appendChild(btnNext1);

  const btnNext5 = document.createElement("button");
  btnNext5.innerHTML = "»";
  btnNext5.className = "nav-btn";
  btnNext5.title = "Avanzar bloque (5 páginas)";
  btnNext5.disabled = endPage >= totalPages;
  btnNext5.onclick = () => { 
    showPage(Math.min(totalPages, startPage + blockSize)); 
    containerScrollTop();
  };
  paginationContainer.appendChild(btnNext5);
}

function containerScrollTop() {
  const container = document.getElementById("songsContainer");
  if (container) {
    const top = container.getBoundingClientRect().top + window.pageYOffset - 100;
    window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }
}

window.addEventListener('resize', renderPagination);

function showPage(page) {
  const container = document.getElementById("songsContainer");
  if (!container) return;

  const isSearchActive = searchInput && searchInput.value.trim() !== "";
  const isCategoryFiltered = currentCategory !== "todos";

  // EN CUALQUIER CATEGORÍA ESPECÍFICA (Entrada, Penitencial, Ofertorio, etc.):
  if (isCategoryFiltered) {
    allSongs.forEach(song => {
      song.style.setProperty("display", "none", "important");
      song.classList.add("hidden-by-page");
    });

    if (filteredSongs.length === 0) {
      let noResultsMsg = document.getElementById("search-no-results");
      if (!noResultsMsg) {
        noResultsMsg = document.createElement("div");
        noResultsMsg.id = "search-no-results";
        noResultsMsg.className = "search-no-results-msg";
        noResultsMsg.innerHTML = `
          <i data-lucide="search-x" class="no-results-icon"></i>
          <h3>No se encontraron cantos</h3>
          <p>Intenta con otras palabras clave o cambia el filtro de búsqueda.</p>
        `;
        container.appendChild(noResultsMsg);
      } else {
        noResultsMsg.style.display = "flex";
      }
    } else {
      const noResultsMsg = document.getElementById("search-no-results");
      if (noResultsMsg) noResultsMsg.style.display = "none";

      filteredSongs.forEach(song => {
        song.style.setProperty("display", "flex", "important");
        song.classList.remove("hidden-by-page");
      });
    }

    const paginationContainer = document.getElementById("pagination");
    if (paginationContainer) paginationContainer.innerHTML = "";
    container.style.opacity = "1";
    if (window.lucide) window.lucide.createIcons();
    return;
  }

  // SOLO EN LA CATEGORÍA "TODOS": Se aplica la paginación de 5 canciones por página
  const list = isSearchActive ? filteredSongs : allSongs;
  const totalPages = Math.ceil(list.length / songsPerPage) || 1;

  currentPage = Math.max(1, Math.min(page, totalPages));

  allSongs.forEach(song => {
    song.style.setProperty("display", "none", "important");
    song.classList.add("hidden-by-page");
  });
  
  if (list.length === 0) {
    let noResultsMsg = document.getElementById("search-no-results");
    if (!noResultsMsg) {
      noResultsMsg = document.createElement("div");
      noResultsMsg.id = "search-no-results";
      noResultsMsg.className = "search-no-results-msg";
      noResultsMsg.innerHTML = `
        <i data-lucide="search-x" class="no-results-icon"></i>
        <h3>No se encontraron cantos</h3>
        <p>Intenta con otras palabras clave o cambia el filtro de búsqueda.</p>
      `;
      container.appendChild(noResultsMsg);
    } else {
      noResultsMsg.style.display = "flex";
    }
    const paginationContainer = document.getElementById("pagination");
    if (paginationContainer) paginationContainer.innerHTML = "";
  } else {
    const noResultsMsg = document.getElementById("search-no-results");
    if (noResultsMsg) noResultsMsg.style.display = "none";

    const start = (currentPage - 1) * songsPerPage;
    const end = start + songsPerPage;
    list.forEach((song, index) => {
      if (index >= start && index < end) {
        song.style.setProperty("display", "flex", "important");
        song.classList.remove("hidden-by-page");
      } else {
        song.style.setProperty("display", "none", "important");
        song.classList.add("hidden-by-page");
      }
    });
    renderPagination();
  }

  container.style.opacity = "1";
  if (window.lucide) window.lucide.createIcons();
  if (typeof window.updateAllRepertoireButtons === "function") {
    window.updateAllRepertoireButtons();
  }
}

function filterByCategory(category) {
  // Asegurar que el input de búsqueda esté limpio si se llama directamente
  if (searchInput && searchInput.value) {
    searchInput.value = "";
  }
  const clearBtn = document.getElementById("btnClearSearchInput");
  if (clearBtn) clearBtn.style.display = "none";

  const clean = s => (s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, "").toLowerCase().trim();
  const rawCat = (category || "").trim();
  const cleanTargetCat = clean(rawCat);

  const container = document.getElementById("songsContainer");
  const sectionTitle = document.getElementById("songsSectionTitle");

  if (!cleanTargetCat || cleanTargetCat === "todos") {
    currentCategory = "todos";
    filteredSongs = [];
    if (window.userManualSortActive && typeof window.sortSongsByCurrentCriteria === "function") {
      window.sortSongsByCurrentCriteria(allSongs);
    } else {
      // Por defecto: En la sección "Todos", mostrar de manera aleatoria cada vez que se refresca o entra a Todos
      if (typeof window.shuffleSongs === "function") {
        window.shuffleSongs(allSongs);
      }
    }
    if (container) {
      container.classList.remove("category-filtered");
      allSongs.forEach(song => container.appendChild(song));
    }
    if (sectionTitle) sectionTitle.textContent = "Todas las canciones";
  } else {
    currentCategory = rawCat;
    if (container) {
      container.classList.add("category-filtered");
    }
    if (sectionTitle) {
      const activeBtn = Array.from(document.querySelectorAll(".category-btn")).find(b => clean(b.dataset.category) === cleanTargetCat);
      sectionTitle.textContent = activeBtn ? activeBtn.textContent.trim() : rawCat;
    }

    filteredSongs = allSongs.filter(song => {
      const songCat = clean(song.dataset.category);
      return songCat === cleanTargetCat;
    });

    if (window.userManualSortActive && typeof window.sortSongsByCurrentCriteria === "function") {
      window.sortSongsByCurrentCriteria(filteredSongs);
    } else {
      // En Entrada, Penitencial, Gloria y las demás categorías: orden alfabético de la A a la Z
      // Multi-nivel: Título letra a letra -> si coincide, Autor letra a letra -> ID
      filteredSongs.sort((a, b) => (typeof window.compareSongsSmart === "function" ? window.compareSongsSmart(a, b) : 0));
    }

    if (container) {
      filteredSongs.forEach(song => container.appendChild(song));
    }
  }
  currentPage = 1;
  showPage(currentPage);
}

/* ==============================
   7. MOSTRAR / OCULTAR ACORDES, NOTACIÓN & TRANSPOSICIÓN
============================== */
const toggleChordsBtn = document.getElementById("toggleChordsBtn");
window.showChords = localStorage.getItem("showChords") !== "false";
window.chordNotation = localStorage.getItem("chordNotation") || "english"; 
window.transposeOffset = 0; 

const NOTES_ENG = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const BEMOLES_MAP = { "Db": "C#", "Eb": "D#", "Gb": "F#", "Ab": "G#", "Bb": "A#" };
const LATIN_MAP = { 
  'C': 'Do', 'C#': 'Do#', 'D': 'Re', 'D#': 'Re#', 'E': 'Mi', 
  'F': 'Fa', 'F#': 'Fa#', 'G': 'Sol', 'G#': 'Sol#', 'A': 'La', 'A#': 'La#', 'B': 'Si' 
};
const LATIN_SHARPS_ARRAY = ["Do", "Do#", "Re", "Re#", "Mi", "Fa", "Fa#", "Sol", "Sol#", "La", "La#", "Si"];

function processChordString(text, semitones, toLatin) {
    let result = "";
    let debt = 0;
    let i = 0;
    while (i < text.length) {
        const char = text[i];
        const isNoteStart = (i === 0 || /[\s\-\/\(]/.test(text[i - 1]));
        const match = isNoteStart ? text.substring(i).match(/^([A-G][#b]?)/) : null;
        if (match) {
            let root = match[1];
            i += root.length;
            let normalized = BEMOLES_MAP[root] || root;
            let idx = NOTES_ENG.indexOf(normalized);
            let finalRoot = root;
            if (idx !== -1) {
                let newIdx = (idx + semitones) % 12;
                if (newIdx < 0) newIdx += 12;
                let transposedRoot = NOTES_ENG[newIdx];
                finalRoot = toLatin ? (LATIN_MAP[transposedRoot] || transposedRoot) : transposedRoot;
            } else if (toLatin) {
                finalRoot = LATIN_MAP[root] || root;
            }
            debt += (finalRoot.length - root.length);
            result += finalRoot;
        } 
        else if (char === " " && debt > 0) {
            debt--;
            i++;
        } 
        else {
            result += char;
            i++;
        }
    }
    return result;
}

function getOriginalKeyRaw(html) {
    if (!html) return null;
    const temp = document.createElement("div");
    temp.innerHTML = sanitizeLyricsHtml(html);
    const firstChord = temp.querySelector(".chord");
    if (!firstChord) return null;
    let note = firstChord.textContent.trim().match(/([A-G][#b]?)/);
    if (!note) return null;
    let root = note[1];
    return BEMOLES_MAP[root] || root;
}

function getOriginalKey(html) {
    const raw = getOriginalKeyRaw(html);
    if (!raw) return null;
    let idx = NOTES_ENG.indexOf(raw);
    if (idx === -1) return raw;
    return window.chordNotation === "latin" ? LATIN_SHARPS_ARRAY[idx] : raw;
}

function getTransposedKeyName(html, offset) {
    const rawKey = getOriginalKeyRaw(html);
    if (!rawKey) return null;
    let idx = NOTES_ENG.indexOf(rawKey);
    if (idx === -1) return null;
    
    let targetIdx = (idx + offset) % 12;
    if (targetIdx < 0) targetIdx += 12;
    
    const isLatin = window.chordNotation === "latin";
    const transposedRoot = NOTES_ENG[targetIdx];
    return isLatin ? (LATIN_MAP[transposedRoot] || transposedRoot) : transposedRoot;
}

// Partes de un acorde (inglés: A-G, español: Do-Si), compartidas por todas las expresiones de acordes.
// Terminaciones admitidas: m, maj, min, dim, aug, sus2/4, add2/9, números (7, 9, 13...), M7, 7M, +, b5, #9, (b9)
const CHORD_SUFFIX_SRC = "(?:m|maj|min|dim|aug|sus[24]?|add[29]?|[0-9]{1,2}|M[0-9]{1,2}|M|-[0-9]|[+]|[b#][0-9]{1,2}|\\([b#]?[0-9]{1,2}\\))*";
const CHORD_ENG_SRC = "[A-G][#b]?" + CHORD_SUFFIX_SRC + "(?:\\/[A-G][#b]?)?";
const CHORD_LAT_SRC = "(?:Do|Re|Mi|Fa|Sol|La|Si)[#b]?" + CHORD_SUFFIX_SRC + "(?:\\/(?:Do|Re|Mi|Fa|Sol|La|Si)[#b]?)?";
const CHORD_ENG_RE = new RegExp("^" + CHORD_ENG_SRC + "$");
const CHORD_LAT_RE = new RegExp("^" + CHORD_LAT_SRC + "$", "i");
// "mi" y "la" son palabras y también acordes: solo se tratan como palabra si la línea no tiene ningún acorde seguro
const AMBIGUOUS_CHORD_WORD = /^(?:la|mi)$/i;

// Formas de un token para probarlo como acorde: sin signos de relleno, y conservando el ")" final de "G7(b9)"
// Acorde suelto o varios unidos con "/", como "A/F#m/B7/E"
const isChordChain = (text) => CHORD_ENG_RE.test(text) || CHORD_LAT_RE.test(text) ||
    (text.includes("/") && text.split("/").filter(Boolean).every(part => CHORD_ENG_RE.test(part) || CHORD_LAT_RE.test(part)));

const chordTokenForms = (token) => {
    const lead = token.replace(/^[|:\(\[\{\/\-]+/, '');
    return [lead.replace(/[|:\)\]\}\/\-]+$/, '').trim(), lead.replace(/[|:\]\}\/\-]+$/, '').trim()];
};

const isStrongChordToken = (token) => {
    const forms = chordTokenForms(token).filter(Boolean);
    return forms.some(f => !AMBIGUOUS_CHORD_WORD.test(f) && isChordChain(f));
};

const isChordTokenStrict = (token) => {
    if (!token) return false;
    const forms = chordTokenForms(token);
    if (!forms[0]) return true;
    if (/^(?:bis|x[0-9]+|%|\/\/|\|\||\|\|:\||:\|\||\|:\||\|:)$/i.test(forms[0])) return true;
    return forms.some(f => f && isChordChain(f));
};

// Pone la clase de acorde a una línea, dejando fuera las etiquetas de formato (<b>, <i>...) de sus extremos
const wrapChordLine = (line) => {
    const [, open, body, close] = line.match(/^((?:\s*<[^>]+>)*)(.*?)((?:<[^>]+>\s*)*)$/);
    return `${open}<span class="chord">${body}</span>${close}`;
};

// Palabras comunes de letra: si aparecen en una línea, esa línea no es de acordes
const LYRIC_WORDS_REGEX = /\b(el|la|los|las|un|una|unos|unas|de|del|que|en|y|por|para|con|sin|sobre|su|sus|mi|mis|tu|tus|dios|señor|cristo|jesus|paz|cielo|tierra|gloria|santo|padre|hijo|espiritu|amor|vida|fe|gracia|canten|alabamos|bendecimos|adoramos|glorificamos|gracias|piedad|nosotros|mundo|pecado|cordero|virgen|maria|auxiliadora|al|hoy|te|nos|danos|aleluya|hombres|ama|inmensa|celestial|poderoso|unico|jesucristo|hizo|hagan|vengan|oigan|noche|dia|luz|cruz)\b/gi;

const isPureChordLine = (rawLine) => {
    const line = rawLine.replace(/<[^>]+>/g, '').trim();
    if (!line) return false;
    if (/^\[\s*(coro|estrofa|puente|intro|verso|final|coda|pre-coro|estribillo)[^\]]*\]$/i.test(line)) return false;
    const tokens = line.split(/\s+/).filter(t => t.length > 0);
    if (tokens.length === 0) return false;
    // Si hay palabras de letra la línea no es de acordes; "mi" y "la" no cuentan si la línea tiene un acorde seguro (Mi7, La7, Am...)
    const hasStrongChord = tokens.some(isStrongChordToken);
    const lyricWords = line.match(LYRIC_WORDS_REGEX) || [];
    if (lyricWords.some(w => !(hasStrongChord && AMBIGUOUS_CHORD_WORD.test(w)))) return false;
    for (const t of tokens) {
        if (!isChordTokenStrict(t)) return false;
    }
    return true;
};

function formatLyricsWithChordsRaw(rawLyrics) {
    if (!rawLyrics) return "";
    let content = String(rawLyrics).replace(/^(?:\s*\n)+/, "").trimEnd(); // conserva los espacios de la primera línea
    
    // Auto-desescapar si vino como texto plano HTML codificado (&lt;span, &lt;pre, &lt;b)
    if (content.includes("&lt;") && (content.includes("&lt;span") || content.includes("&lt;pre") || content.includes("&lt;b"))) {
        const txt = document.createElement("textarea");
        txt.innerHTML = content;
        content = txt.value;
    }

    // Quitar tags <pre> previos desincronizados
    content = content.replace(/<\/?pre[^>]*>/gi, "").replace(/^(?:\s*\n)+/, "").trimEnd();

    // Letra ya formateada: solo se marcan las líneas de acordes que hayan quedado sin marcar
    if (content.includes('class="chord"') || content.includes("class='chord'")) {
        return content.split(/\r?\n/)
            .map(line => (!/<\/?span/i.test(line) && isPureChordLine(line)) ? wrapChordLine(line) : line)
            .join("\n");
    }

    const lines = content.split(/\r?\n/);
    const formattedLines = [];

    const chordBracketRegex = new RegExp("\\[\\s*(" + CHORD_ENG_SRC + "|" + CHORD_LAT_SRC + ")\\s*\\]", "gi");
    const chordPattern = new RegExp("\\b(" + CHORD_ENG_SRC + "|" + CHORD_LAT_SRC + ")(?![A-Za-z0-9])", "g");

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        const cleanText = trimmed.replace(/<[^>]+>/g, "").trim();

        if (!trimmed) {
            formattedLines.push("");
            continue;
        }

        // Marcadores de sección tipo [CORO], [ESTROFA], [PUENTE], [INTRO], [FINAL]
        if (/^\[\s*(coro|estrofa|puente|intro|final|verso|coda|pre-coro|estribillo)[^\]]*\]$/i.test(cleanText)) {
            formattedLines.push(`<b>${trimmed}</b>`);
            continue;
        }

        // 1. Línea pura de acordes
        if (isPureChordLine(line)) {
            // Reemplazar [Acorde] por Acorde compensando espacios para no desalinear con la letra inferior
            let cleanChordLine = line.replace(/\[\s*([^\]]+?)\s*\]/g, (match, chordInside) => {
                if (isChordTokenStrict(chordInside)) {
                    const diff = match.length - chordInside.length;
                    return chordInside + (diff > 0 ? " ".repeat(diff) : "");
                }
                return match;
            });
            formattedLines.push(wrapChordLine(cleanChordLine));
        } else {
            // 2. Línea instrumental / Intro (ej. Intro: || Bm, G7 :|| o <b>Intro:</b> G C D)
            // Se valida contra cleanText para que funcione sin importar si 'Intro' está en negrita <b>, cursiva <i> o subrayado <u>
            const isInstrumental = /^(?:intro|instrumental|zampoña|quena|guitarra|solo|interludio|final|coda|bis)\b/i.test(cleanText);

            if (isInstrumental) {
                // Eliminar corchetes en acordes si los hubiera en la línea instrumental: [Sol] -> Sol
                let processedLine = line.replace(/\[\s*([A-Za-z0-9#b/+\-]+)\s*\]/g, (m, c) => {
                    return isChordTokenStrict(c) ? c : m;
                });
                // Pintar los acordes preservando barras ||, comas, repeticiones y tags HTML
                const processedInstrumental = processedLine.replace(chordPattern, (match) => {
                    return `<span class="chord">${match}</span>`;
                });
                formattedLines.push(processedInstrumental);
            } else {
                // 3. Letra con acordes incrustados entre corchetes (estándar ChordPro, ej. tiem[Sol]po o Al[C]zad la ca[G]beza)
                if (chordBracketRegex.test(line)) {
                    chordBracketRegex.lastIndex = 0;
                    let textLine = "";
                    let chordEntries = [];
                    let lastIndex = 0;
                    let match;
                    while ((match = chordBracketRegex.exec(line)) !== null) {
                        textLine += line.substring(lastIndex, match.index);
                        chordEntries.push({ pos: textLine.length, chord: match[1].trim() });
                        lastIndex = match.index + match[0].length;
                    }
                    textLine += line.substring(lastIndex);

                    let chordLine = "";
                    chordEntries.forEach(entry => {
                        if (chordLine.length < entry.pos) {
                            chordLine = chordLine.padEnd(entry.pos, " ");
                        } else if (chordLine.length > 0) {
                            chordLine += " ";
                        }
                        chordLine += entry.chord;
                    });

                    if (chordLine.trim()) {
                        formattedLines.push(`<span class="chord">${chordLine}</span>`);
                    }
                    if (textLine.trim()) {
                        formattedLines.push(textLine);
                    }
                } else {
                    const processedLine = line.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
                    formattedLines.push(processedLine);
                }
            }
        }
    }

    return formattedLines.join("\n");
}

// Toda letra formateada pasa por la limpieza antes de usarse
// Los acordes se guardan siempre en inglés (A-G): convierte los escritos en español (Do-Si) dentro de las líneas
// marcadas como acordes. Los espacios sobrantes se reponen para que cada acorde siga sobre su sílaba.
const ENGLISH_BY_LATIN = { Do: "C", Re: "D", Mi: "E", Fa: "F", Sol: "G", La: "A", Si: "B" };
const LATIN_CHORD_IN_LINE = new RegExp("(^|[\\s\\-\\/(\\[|:])(Do|Re|Mi|Fa|Sol|La|Si)(?=[#b]?" + CHORD_SUFFIX_SRC + "(?:[\\s\\-\\/)\\]|.,;:]|$))", "g");

// Cambia los acordes de una letra sin mover los siguientes: lo que un acorde crece se descuenta de los espacios
// que le siguen en su línea (aunque estén fuera de su etiqueta) y lo que se achica se repone.
const mapChords = (html, convert) => {
    const spans = [];
    let debt = 0;
    let canBeEmpty = true; // al inicio de línea o tras otro espacio no hace falta dejar ninguno
    return html.split(/(<[^>]*>|\r?\n| +)/).map(part => {
        if (!part) return part;
        if (part.startsWith("<")) {
            if (/^<span\b/i.test(part)) spans.push(/class=["']chord["']/.test(part));
            else if (/^<\/span/i.test(part)) spans.pop();
            return part;
        }
        if (part.endsWith("\n")) {
            debt = 0;
            canBeEmpty = true;
            return part;
        }
        if (part.startsWith(" ")) {
            const wanted = part.length - debt;
            const length = Math.max(wanted, canBeEmpty ? 0 : 1); // dos acordes nunca quedan pegados
            debt = length - wanted;
            canBeEmpty = true;
            return " ".repeat(length);
        }
        canBeEmpty = false;
        if (!spans.includes(true)) return part;
        const changed = convert(part);
        debt += changed.length - part.length;
        return changed;
    }).join("");
};

const chordsToEnglish = (html) => mapChords(html,
    text => text.replace(LATIN_CHORD_IN_LINE, (m, before, note) => before + ENGLISH_BY_LATIN[note]));

window.formatLyricsWithChords = function(rawLyrics) {
  return sanitizeLyricsHtml(chordsToEnglish(formatLyricsWithChordsRaw(rawLyrics)));
};

// EDITAR PARA MÍ: copia personal de una letra, guardada en este navegador; la canción original no cambia
let editingKey = null;
let showingOriginal = false;
const byId = (id) => document.getElementById(id);
const myKey = () => "voxdei_mine_" + (byId("popupTitulo")?.textContent || "").trim() + "|" + (byId("popupAutor")?.textContent || "").trim();

function refreshMyMenu(mine) {
    byId("btnMyToggle").style.display = byId("btnMyReset").style.display = mine ? "" : "none";
    byId("btnMyToggle").querySelector("span").textContent = showingOriginal ? "Ver mi versión" : "Ver original";
}

function endMyEdit() {
    editingKey = null;
    byId("popupTexto").removeAttribute("contenteditable");
    byId("myEditBar").style.display = "none";
    window.CSS?.highlights?.delete("my-chords");
}
window.resetMyView = () => { showingOriginal = false; endMyEdit(); };

const closeMyMenu = () => { byId("popupMoreDropdown").style.display = "none"; };

byId("btnMyEdit")?.addEventListener("click", () => {
    const texto = byId("popupTexto");
    closeMyMenu();
    window.transposeOffset = 0;
    showingOriginal = false;
    window.renderPopupLyrics();
    const source = localStorage.getItem(myKey()) || window.originalPopupLyrics;
    texto.innerHTML = window.sanitizeLyricsHtml(mapChords(window.formatLyricsWithChords(source),
        text => processChordString(text, 0, window.chordNotation === "latin")));
    texto.classList.remove("sin-acordes");
    texto.contentEditable = "true";
    byId("myEditBar").style.display = "flex";
    editingKey = myKey();
});

byId("btnMySave")?.addEventListener("click", () => {
    const html = byId("popupTexto").innerHTML.replace(/<br\s*\/?>|<div[^>]*>/gi, "\n").replace(/<\/div>/gi, "");
    // Las líneas que son solo acordes se vuelven a marcar enteras, incluidos los recién escritos
    const lines = html.split("\n").map(line => {
        const plain = line.replace(/<span class="chord">([^<]*)<\/span>/g, "$1");
        return isPureChordLine(plain) ? wrapChordLine(plain) : line;
    });
    localStorage.setItem(editingKey, window.formatLyricsWithChords(lines.join("\n")));
    endMyEdit();
    window.renderPopupLyrics();
});

byId("btnMyCancel")?.addEventListener("click", () => { endMyEdit(); window.renderPopupLyrics(); });

byId("btnMyToggle")?.addEventListener("click", () => {
    closeMyMenu();
    endMyEdit();
    showingOriginal = !showingOriginal;
    window.renderPopupLyrics();
});

byId("btnMyReset")?.addEventListener("click", () => {
    closeMyMenu();
    if (!confirm("¿Borrar tus cambios y volver a la canción original?")) return;
    endMyEdit();
    localStorage.removeItem(myKey());
    window.renderPopupLyrics();
});

byId("myEditBar")?.addEventListener("mousedown", e => e.preventDefault()); // conserva la selección
byId("myEditBar")?.addEventListener("click", e => {
    const button = e.target.closest("[data-cmd]");
    if (!button) return;
    document.execCommand(button.dataset.cmd, false, null);
});

// Pinta las líneas de acordes mientras se escribe, sin tocar el texto ni mover el cursor
function paintTypedChords() {
    if (!window.CSS?.highlights || !window.Highlight) return; // navegador antiguo: se colorean al guardar
    const walker = document.createTreeWalker(byId("popupTexto"), NodeFilter.SHOW_TEXT);
    const nodes = [];
    let text = "";
    while (walker.nextNode()) {
        nodes.push({ node: walker.currentNode, start: text.length });
        text += walker.currentNode.data;
    }
    const point = (position) => {
        const found = nodes.findLast(item => item.start <= position);
        return [found.node, position - found.start];
    };
    const ranges = [];
    let start = 0;
    text.split("\n").forEach(line => {
        if (line.trim() && isPureChordLine(line)) {
            const range = document.createRange();
            range.setStart(...point(start));
            range.setEnd(...point(start + line.length));
            ranges.push(range);
        }
        start += line.length + 1;
    });
    window.CSS.highlights.set("my-chords", new window.Highlight(...ranges));
}
byId("popupTexto")?.addEventListener("input", () => { if (editingKey) paintTypedChords(); });

// Mientras se escribe, las flechas y los deslizamientos no deben cambiar de canción
["keydown", "keyup", "touchstart", "touchend"].forEach(type => byId("popupTexto")?.addEventListener(type, e => {
    if (!editingKey) return;
    e.stopPropagation();
    if (type === "keydown" && e.key === "Enter") {
        e.preventDefault();
        document.execCommand("insertText", false, "\n");
    }
}));
byId("popupTexto")?.addEventListener("paste", e => {
    if (!editingKey) return;
    e.preventDefault();
    document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
});

window.renderPopupLyrics = function() {
    const textoElem = document.getElementById("popupTexto");
    const transpInfoElem = document.getElementById("popupTranspInfo");
    if(!textoElem || !window.originalPopupLyrics) return;
    if (editingKey === myKey()) return; // no pisar lo que se está escribiendo
    if (editingKey) endMyEdit();

    let content = window.originalPopupLyrics;
    
    // Auto-desescapar si vino como texto codificado
    if (content.includes("&lt;") && (content.includes("&lt;span") || content.includes("&lt;pre") || content.includes("&lt;b"))) {
        const txt = document.createElement("textarea");
        txt.innerHTML = content;
        content = txt.value;
    }
    content = sanitizeLyricsHtml(content);
    
    // Quitar cualquier tag <pre> residual
    content = content.replace(/<\/?pre[^>]*>/gi, "");

    content = window.formatLyricsWithChords(content);
    window.originalPopupLyrics = content;
    const mine = localStorage.getItem(myKey());
    refreshMyMenu(mine);
    if (mine && !showingOriginal) content = window.formatLyricsWithChords(mine);

    // NORMALIZACIÓN ESTRUCTURAL PROACTIVA
    content = content.replace(/<\/?pre[^>]*>/gi, "");
    
    // 2. Normalizar las etiquetas de formato que están solas en líneas, evitando "saltos fantasma" al ocultar acordes
    content = content.replace(/\r?\n\s*(<(?:b|strong|i|em|u)>)\s*\r?\n/gi, '\n\n$1');
    content = content.replace(/\r?\n\s*(<\/(?:b|strong|i|em|u)>)\s*\r?\n/gi, '$1\n\n');
    
    // 3. Limpiar saltos de línea múltiples consecutivos redundantes
    content = content.replace(/\n{3,}/g, '\n\n');
    content = content.replace(/^(?:\s*\n)+/, "").trimEnd();

    if (window.transposeOffset !== 0) {
        const originalKey = getOriginalKey(window.originalPopupLyrics);
        if (originalKey) {
            const offsetStr = (window.transposeOffset > 0 ? "+" : "") + window.transposeOffset;
            const unit = Math.abs(window.transposeOffset) === 1 ? "semitono" : "semitonos";
            transpInfoElem.textContent = `Tono original: ${originalKey} | ${offsetStr} ${unit}`;
            transpInfoElem.style.display = "block";
        } else {
            transpInfoElem.style.display = "none";
        }
    } else {
        transpInfoElem.style.display = "none";
    }

    // Ancho fijo del bloque centrado: el de la línea más larga en cualquier tono y notación,
    // para que la letra no se desplace a los lados al usar esos botones
    const sizer = document.createElement("div");
    let widestLine = 0;
    for (let semitones = 0; semitones < 12; semitones++) {
        for (const toLatin of [false, true]) {
            sizer.innerHTML = mapChords(content, text => processChordString(text, semitones, toLatin));
            sizer.textContent.split("\n").forEach(line => { widestLine = Math.max(widestLine, line.length); });
        }
    }
    textoElem.style.minWidth = `min(${widestLine}ch, 100%)`;

    if (window.showChords) {
        content = mapChords(content, text => processChordString(text, window.transposeOffset, window.chordNotation === "latin"));
        textoElem.innerHTML = content;
        textoElem.classList.remove("sin-acordes");
    } else {
        const lines = content.split(/\r?\n/);
        const processedLines = [];
        let pendingOpeningTags = "";
        const tempDiv = document.createElement("div");

        lines.forEach(line => {
            // Permitir detección flexible de acordes (por clase o estructura)
            const hasChord = line.includes('class="chord"') || line.includes("class='chord'") || /class=['"]chord['"]/.test(line);
            const lineWithoutChords = line.replace(/<span[^>]*class=['"]chord['"][^>]*>[\s\S]*?<\/span>/g, "");
            
            // Usar la potencia del DOM para ignorar etiquetas HTML y entidades de espacio como &nbsp; de forma 100% fiable
            tempDiv.innerHTML = lineWithoutChords;
            const hasText = tempDiv.textContent.trim() !== "";

            if (hasText) {
                let cleanLine = lineWithoutChords;
                if (pendingOpeningTags) {
                    cleanLine = pendingOpeningTags + cleanLine;
                    pendingOpeningTags = "";
                }
                processedLines.push(cleanLine);
            } else {
                const tags = lineWithoutChords.match(/<[^>]+>/g) || [];
                if (tags.length > 0) {
                    const closingTags = [];
                    const openingTags = [];
                    tags.forEach(tag => {
                        if (tag.startsWith("</")) {
                            closingTags.push(tag);
                        } else {
                            openingTags.push(tag);
                        }
                    });
                    if (closingTags.length > 0 && processedLines.length > 0) {
                        processedLines[processedLines.length - 1] += closingTags.join("");
                    }
                    if (openingTags.length > 0) {
                        pendingOpeningTags += openingTags.join("");
                    }
                }

                if (!hasChord && line.trim() === "") {
                    if (processedLines.length > 0 && processedLines[processedLines.length - 1] !== "") {
                        processedLines.push("");
                    }
                }
            }
        });

        if (pendingOpeningTags && processedLines.length > 0) {
            processedLines[processedLines.length - 1] += pendingOpeningTags;
        }

        while(processedLines.length > 0 && processedLines[processedLines.length - 1].trim() === "") {
            processedLines.pop();
        }

        textoElem.innerHTML = processedLines.join("\n");
        textoElem.classList.add("sin-acordes");
    }
    
    if(window.tamañoFuente) {
        textoElem.style.setProperty("font-size", window.tamañoFuente + "px", "important");
    }
    if(window.espaciadoLinea) {
        textoElem.style.lineHeight = window.espaciadoLinea;
    }
};

function updateChordsVisibility() {
  if (toggleChordsBtn) {
    toggleChordsBtn.innerHTML = window.showChords 
      ? `${SVG_MUSIC_OFF} Ocultar acordes` 
      : `${SVG_MUSIC} Mostrar acordes`;
  }
  document.querySelectorAll(".chord").forEach(span => span.style.display = window.showChords ? "inline" : "none");
  const popup = document.getElementById("popupLetra");
  if (popup && popup.classList.contains("active")) window.renderPopupLyrics();
  localStorage.setItem("showChords", window.showChords);
}

toggleChordsBtn?.addEventListener("click", e => {
  e.preventDefault();
  window.showChords = !window.showChords;
  updateChordsVisibility();
});

/* ========================
   8. REPERTORIO (DRAG & DROP + LÓGICA Y ESQUEMAS LITÚRGICOS)
======================== */
window.LITURGICAL_SCHEMAS = {
  ordinario: {
    id: "ordinario",
    name: "Tiempo Ordinario (Misa Dominical)",
    shortName: "Misa Ordinaria",
    icon: "🕊️",
    description: "Estructura estándar de la Misa para los domingos del Tiempo Ordinario.",
    note: "Se canta el Gloria y el Aleluya. Todos los momentos ordinarios de la celebración están presentes.",
    keySteps: ["entrada", "gloria", "ofertorio", "santo", "comunion", "salida"],
    steps: [
      { key: "entrada", label: "Entrada", aliases: ["entrada"], required: true },
      { key: "piedad", label: "Piedad", aliases: ["piedad", "perdon", "perdón", "señor ten piedad", "senor ten piedad"], required: true },
      { key: "gloria", label: "Gloria", aliases: ["gloria"], required: true },
      { key: "salmo", label: "Salmo", aliases: ["salmo", "himnos", "salmos"], required: false },
      { key: "aleluya", label: "Aleluya", aliases: ["aleluya", "aclamacion", "aclamación"], required: true },
      { key: "ofertorio", label: "Ofertorio", aliases: ["ofertorio", "ofrendas", "ofrenda"], required: true },
      { key: "santo", label: "Santo", aliases: ["santo"], required: true },
      { key: "padrenuestro", label: "Padre Nuestro", aliases: ["padre nuestro", "padrenuestro"], required: false },
      { key: "cordero", label: "Cordero / Paz", aliases: ["cordero", "paz"], required: true },
      { key: "comunion", label: "Comunión", aliases: ["comunion", "comunión"], required: true },
      { key: "meditacion", label: "Meditación", aliases: ["adoracion", "adoración", "meditacion", "meditación"], required: false },
      { key: "salida", label: "Salida", aliases: ["salida", "despedida", "envio", "envío", "mariano", "marianos"], required: true }
    ]
  },
  confirmacion: {
    id: "confirmacion",
    name: "Misa de Confirmación",
    shortName: "Confirmación",
    icon: "🔥",
    description: "Celebración solemne con el Obispo donde los confirmandos reciben el don del Espíritu Santo.",
    note: "Momento central: Unción con el Santo Crisma e Imposición de Manos. Se entonan cantos fervientes al Espíritu Santo.",
    keySteps: ["entrada", "gloria", "espiritusanto", "ofertorio", "santo", "comunion", "salida"],
    steps: [
      { key: "entrada", label: "Entrada", aliases: ["entrada"], required: true },
      { key: "piedad", label: "Piedad", aliases: ["piedad", "perdon", "perdón"], required: true },
      { key: "gloria", label: "Gloria", aliases: ["gloria"], required: true },
      { key: "salmo", label: "Salmo", aliases: ["salmo", "himnos"], required: false },
      { key: "aleluya", label: "Aleluya", aliases: ["aleluya", "aclamacion"], required: true },
      { key: "espiritusanto", label: "Espíritu Santo (Unción)", aliases: ["espiritu", "espíritu", "espiritusanto", "espíritu santo"], special: true, required: true },
      { key: "ofertorio", label: "Ofertorio", aliases: ["ofertorio", "ofrendas"], required: true },
      { key: "santo", label: "Santo", aliases: ["santo"], required: true },
      { key: "padrenuestro", label: "Padre Nuestro", aliases: ["padre nuestro", "padrenuestro"], required: false },
      { key: "cordero", label: "Cordero / Paz", aliases: ["cordero", "paz"], required: true },
      { key: "comunion", label: "Comunión", aliases: ["comunion", "comunión"], required: true },
      { key: "salida", label: "Envío Misionero", aliases: ["salida", "envio", "envío", "contemporaneo", "salesianos"], required: true }
    ]
  },
  bautismo: {
    id: "bautismo",
    name: "Misa con Rito de Bautismo",
    shortName: "Bautizo",
    icon: "💧",
    description: "Celebración del sacramento de iniciación a la vida cristiana y nuevo nacimiento por el agua.",
    note: "Destacan los cantos alusivos al Agua Viva, la Luz de Cristo y la incorporación a la Iglesia.",
    keySteps: ["entrada", "aleluya", "bautismo_agua", "ofertorio", "santo", "comunion", "salida"],
    steps: [
      { key: "entrada", label: "Entrada", aliases: ["entrada"], required: true },
      { key: "piedad", label: "Piedad", aliases: ["piedad", "perdon", "perdón"], required: true },
      { key: "gloria", label: "Gloria", aliases: ["gloria"], required: true },
      { key: "salmo", label: "Salmo", aliases: ["salmo"], required: false },
      { key: "aleluya", label: "Aleluya", aliases: ["aleluya", "aclamacion"], required: true },
      { key: "bautismo_agua", label: "Rito Bautismal / Agua", aliases: ["pascua", "comunion", "adoracion"], special: true, required: true },
      { key: "ofertorio", label: "Ofertorio", aliases: ["ofertorio", "ofrendas"], required: true },
      { key: "santo", label: "Santo", aliases: ["santo"], required: true },
      { key: "cordero", label: "Cordero / Paz", aliases: ["cordero", "paz"], required: true },
      { key: "comunion", label: "Comunión", aliases: ["comunion", "comunión"], required: true },
      { key: "salida", label: "Salida Mariana", aliases: ["salida", "mariano", "marianos"], required: true }
    ]
  },
  matrimonio: {
    id: "matrimonio",
    name: "Misa de Matrimonio",
    shortName: "Matrimonio",
    icon: "💍",
    description: "Alianza conyugal ante Dios y bendición del amor esponsalicio.",
    note: "Se canta el Gloria. Incluye rito de arras/anillos y tradicional consagración a la Santísima Virgen María.",
    keySteps: ["entrada", "gloria", "aleluya", "ofertorio", "santo", "comunion", "consagracion_maria", "salida"],
    steps: [
      { key: "entrada", label: "Entrada Nupcial", aliases: ["entrada", "contemporaneo"], required: true },
      { key: "gloria", label: "Gloria", aliases: ["gloria"], required: true },
      { key: "salmo", label: "Salmo", aliases: ["salmo"], required: false },
      { key: "aleluya", label: "Aleluya", aliases: ["aleluya", "aclamacion"], required: true },
      { key: "matrimonio_anillos", label: "Rito de Anillos / Arras", aliases: ["adoracion", "meditacion", "contemporaneo"], special: true, required: false },
      { key: "ofertorio", label: "Ofertorio", aliases: ["ofertorio"], required: true },
      { key: "santo", label: "Santo", aliases: ["santo"], required: true },
      { key: "padrenuestro", label: "Padre Nuestro (Bendición)", aliases: ["padrenuestro", "padre nuestro"], required: false },
      { key: "cordero", label: "Cordero / Paz", aliases: ["cordero", "paz"], required: true },
      { key: "comunion", label: "Comunión", aliases: ["comunion", "comunión"], required: true },
      { key: "consagracion_maria", label: "Consagración a la Virgen", aliases: ["mariano", "marianos"], special: true, required: true },
      { key: "salida", label: "Salida Festiva", aliases: ["salida", "contemporaneo"], required: true }
    ]
  },
  cuaresma: {
    id: "cuaresma",
    name: "Tiempo de Cuaresma",
    shortName: "Cuaresma",
    icon: "🕯️",
    description: "Tiempo penitencial de 40 días de preparación para la Pascua.",
    note: "Norma litúrgica estricta: Se suprime el Gloria y el Aleluya (se canta la Aclamación al Evangelio sin aleluya). Cantos de conversión y sobriedad.",
    keySteps: ["entrada", "piedad", "aclamacion_cuaresmal", "ofertorio", "santo", "comunion", "salida"],
    steps: [
      { key: "entrada", label: "Entrada Penitencial", aliases: ["entrada", "cuaresma"], required: true },
      { key: "piedad", label: "Señor Ten Piedad", aliases: ["piedad", "perdon", "perdón", "señor ten piedad"], required: true },
      { key: "salmo", label: "Salmo Responsorial", aliases: ["salmo", "himnos"], required: false },
      { key: "aclamacion_cuaresmal", label: "Aclamación (Sin Aleluya)", aliases: ["aclamacion", "aclamación", "cuaresma"], special: true, required: true },
      { key: "ofertorio", label: "Ofertorio", aliases: ["ofertorio", "ofrendas", "cuaresma"], required: true },
      { key: "santo", label: "Santo", aliases: ["santo"], required: true },
      { key: "padrenuestro", label: "Padre Nuestro", aliases: ["padre nuestro", "padrenuestro"], required: false },
      { key: "cordero", label: "Cordero / Paz", aliases: ["cordero", "paz"], required: true },
      { key: "comunion", label: "Comunión", aliases: ["comunion", "comunión", "cuaresma"], required: true },
      { key: "salida", label: "Salida Penitencial", aliases: ["salida", "cuaresma", "adoracion"], required: true }
    ]
  },
  pascua: {
    id: "pascua",
    name: "Pascua y Resurrección",
    shortName: "Pascua",
    icon: "🌅",
    description: "Cincuentena pascual que celebra la Resurrección gloriosa de Jesucristo.",
    note: "Vuelve con júbilo el Gloria Solemne y el Gran Aleluya Pascual. En la salida se canta con gozo a la Virgen (Regina Caeli / Reina del Cielo).",
    keySteps: ["entrada", "gloria", "aleluya", "ofertorio", "santo", "comunion", "salida"],
    steps: [
      { key: "entrada", label: "Entrada Triunfal", aliases: ["entrada", "pascua"], required: true },
      { key: "gloria", label: "Gloria Solemne", aliases: ["gloria"], required: true },
      { key: "salmo", label: "Salmo Pascual", aliases: ["salmo", "pascua"], required: false },
      { key: "aleluya", label: "Gran Aleluya", aliases: ["aleluya", "aclamacion", "pascua"], special: true, required: true },
      { key: "ofertorio", label: "Ofertorio Pascual", aliases: ["ofertorio", "pascua"], required: true },
      { key: "santo", label: "Santo Jubiloso", aliases: ["santo"], required: true },
      { key: "cordero", label: "Cordero de Dios", aliases: ["cordero", "paz"], required: true },
      { key: "comunion", label: "Comunión Pascual", aliases: ["comunion", "comunión", "pascua"], required: true },
      { key: "salida", label: "Salida / Regina Caeli", aliases: ["salida", "mariano", "marianos", "pascua"], required: true }
    ]
  },
  viernes_santo: {
    id: "viernes_santo",
    name: "Viernes Santo (Pasión del Señor)",
    shortName: "Viernes Santo",
    icon: "✝️",
    description: "Celebración de la Pasión y Muerte de Jesucristo en la Cruz.",
    note: "No es una misa (no hay consagración eucarística). La entrada y salida son en estricto silencio. Canto cumbre: Adoración de la Santa Cruz.",
    keySteps: ["salmo", "aclamacion", "adoracion_cruz", "comunion"],
    steps: [
      { key: "entrada", label: "Entrada (En Silencio)", aliases: ["cuaresma", "adoracion"], special: true, required: false },
      { key: "salmo", label: "Salmo 30 (Padre, en tus manos)", aliases: ["salmo", "cuaresma"], required: true },
      { key: "aclamacion", label: "Aclamación a la Pasión", aliases: ["aclamacion", "cuaresma"], required: true },
      { key: "adoracion_cruz", label: "Adoración de la Santa Cruz", aliases: ["cuaresma", "adoracion", "himnos"], special: true, required: true },
      { key: "comunion", label: "Comunión (Reserva)", aliases: ["comunion", "comunión", "cuaresma"], required: true },
      { key: "salida", label: "Salida (En Silencio)", aliases: ["cuaresma"], special: true, required: false }
    ]
  },
  mariana: {
    id: "mariana",
    name: "Fiestas Marianas (Virgen María)",
    shortName: "Misa Mariana",
    icon: "🌹",
    description: "Solemnidades y fiestas dedicadas a la Santísima Virgen María.",
    note: "Entrada, comunión y salida con marcado acento mariano. Canto festivo a la Madre de Dios.",
    keySteps: ["entrada", "gloria", "aleluya", "ofertorio", "santo", "comunion", "salida"],
    steps: [
      { key: "entrada", label: "Entrada Mariana", aliases: ["mariano", "marianos", "entrada"], required: true },
      { key: "piedad", label: "Piedad", aliases: ["piedad", "perdon"], required: true },
      { key: "gloria", label: "Gloria", aliases: ["gloria"], required: true },
      { key: "salmo", label: "Salmo", aliases: ["salmo"], required: false },
      { key: "aleluya", label: "Aleluya", aliases: ["aleluya", "aclamacion"], required: true },
      { key: "ofertorio", label: "Ofertorio", aliases: ["ofertorio", "mariano"], required: true },
      { key: "santo", label: "Santo", aliases: ["santo"], required: true },
      { key: "cordero", label: "Cordero / Paz", aliases: ["cordero", "paz"], required: true },
      { key: "comunion", label: "Comunión", aliases: ["comunion", "mariano", "marianos"], required: true },
      { key: "salida", label: "Himno Solemne a la Virgen", aliases: ["mariano", "marianos", "salida"], special: true, required: true }
    ]
  },
  exequias: {
    id: "exequias",
    name: "Exequias y Misa de Difuntos",
    shortName: "Difuntos / Exequias",
    icon: "🕊️🖤",
    description: "Celebración de la esperanza cristiana en la resurrección y descanso eterno.",
    note: "Cantos de esperanza y confianza en Dios. Rito central: El Último Adiós (aspersión del féretro).",
    keySteps: ["entrada", "salmo", "ofertorio", "santo", "comunion", "ultimo_adios", "salida"],
    steps: [
      { key: "entrada", label: "Entrada (Hacia Ti)", aliases: ["entrada", "adoracion"], required: true },
      { key: "piedad", label: "Señor Ten Piedad", aliases: ["piedad", "perdon"], required: true },
      { key: "salmo", label: "Salmo 22 (El Señor es mi Pastor)", aliases: ["salmo", "himnos"], required: true },
      { key: "aclamacion", label: "Aclamación", aliases: ["aclamacion", "aleluya"], required: false },
      { key: "ofertorio", label: "Ofertorio (Entre tus Manos)", aliases: ["ofertorio", "adoracion"], required: true },
      { key: "santo", label: "Santo", aliases: ["santo"], required: true },
      { key: "cordero", label: "Cordero / Paz", aliases: ["cordero", "paz"], required: true },
      { key: "comunion", label: "Comunión", aliases: ["comunion", "adoracion"], required: true },
      { key: "ultimo_adios", label: "Rito del Último Adiós", aliases: ["adoracion", "salida"], special: true, required: true },
      { key: "salida", label: "Salida de Esperanza", aliases: ["salida", "mariano"], required: true }
    ]
  }
};

window.CORE_LITURGICAL_STEPS = window.LITURGICAL_SCHEMAS.ordinario.steps;

window.getRepertorioContext = function() {
  try {
    const ctx = JSON.parse(localStorage.getItem("repertorio_context")) || {};
    return {
      title: ctx.title || "Repertorio actual",
      isSaved: !!ctx.isSaved,
      lastModified: ctx.lastModified || Date.now(),
      esquema: ctx.esquema || "ordinario"
    };
  } catch (e) {
    return { title: "Repertorio actual", isSaved: false, lastModified: Date.now(), esquema: "ordinario" };
  }
};

window.touchRepertorioModified = function(title = null, isSaved = false, esquema = null) {
  const current = window.getRepertorioContext();
  const updated = {
    title: (title !== null && title !== undefined && String(title).trim()) ? String(title).trim() : current.title,
    isSaved: isSaved,
    lastModified: Date.now(),
    esquema: esquema || current.esquema || "ordinario"
  };
  localStorage.setItem("repertorio_context", JSON.stringify(updated));
  scheduleAccountSync();
  window.renderRepertorioContext();
};

window.getRelativeTime = function(timestamp) {
  if (!timestamp) return "Modificado hace un momento";
  const diffSec = Math.floor((Date.now() - timestamp) / 1000);
  if (diffSec < 30) return "Modificado hace un momento";
  if (diffSec < 60) return "Modificado hace menos de 1 min";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin === 1) return "Modificado hace 1 min";
  if (diffMin < 60) return `Modificado hace ${diffMin} min`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours === 1) return "Modificado hace 1 hora";
  if (diffHours < 24) return `Modificado hace ${diffHours} horas`;
  return `Modificado el ${new Date(timestamp).toLocaleDateString('es-ES', { day: 'numeric', month: 'short' })}`;
};

window.renderRepertorioContext = function() {
  const rep = JSON.parse(localStorage.getItem("repertorio")) || [];
  const saved = JSON.parse(localStorage.getItem("saved_repertorios")) || [];
  const ctx = window.getRepertorioContext();

  const tabCountActivo = document.getElementById("tabCountActivo");
  if (tabCountActivo) tabCountActivo.textContent = rep.length;

  const tabCountGuardados = document.getElementById("tabCountGuardados");
  if (tabCountGuardados) tabCountGuardados.textContent = saved.length;

  const titleEl = document.getElementById("repActiveCelebrationTitle");
  if (titleEl) {
    titleEl.textContent = ctx.title || "Repertorio actual";
  }

  const statusBadge = document.getElementById("repStatusBadge");
  if (statusBadge) {
    if (ctx.isSaved) {
      statusBadge.textContent = "Guardado";
      statusBadge.className = "rep-status-pill committed";
    } else {
      statusBadge.textContent = "Sin guardar";
      statusBadge.className = "rep-status-pill uncommitted";
    }
  }

  const contadorCanciones = document.getElementById("contador-canciones");
  if (contadorCanciones) {
    contadorCanciones.textContent = `${rep.length} ${rep.length === 1 ? 'CANCIÓN ELEGIDA' : 'CANCIONES ELEGIDAS'}`;
  }

  const timeEl = document.getElementById("repLastModifiedText");
  if (timeEl) {
    timeEl.textContent = window.getRelativeTime(ctx.lastModified);
  }
};

/* =========================================
   8.1 CONTROLADOR DE REORDENAMIENTO SUBIR / BAJAR
========================================= */
window.moverCancionRepertorio = function(index, direction) {
  let rep = JSON.parse(localStorage.getItem("repertorio")) || [];
  const targetIndex = index + direction;
  if (targetIndex < 0 || targetIndex >= rep.length) return;
  const item = rep.splice(index, 1)[0];
  rep.splice(targetIndex, 0, item);
  setActiveRepertorio(rep);
  window.touchRepertorioModified(null, false);
  renderizarRepertorio(rep);
  if (typeof initSongButtons === "function") initSongButtons();
};

function renderizarRepertorio(lista, esBusqueda = false) {
    const contenedor = document.getElementById("repertorio-list");
    const mensajeVacio = document.getElementById("empty-message");
    const contadorCanciones = document.getElementById("contador-canciones");
    if (!contenedor) return;
    
    contenedor.innerHTML = "";
    let repertorioActual = JSON.parse(localStorage.getItem("repertorio")) || [];
    if (contadorCanciones) {
      const total = repertorioActual.length;
      contadorCanciones.textContent = `${total} ${total === 1 ? 'CANCION ELEGIDA' : 'CANCIONES ELEGIDAS'}`;
    }

    if (window.renderRepertorioContext) {
      window.renderRepertorioContext();
    }

    if (lista.length === 0) {
      if (!esBusqueda && mensajeVacio) {
        mensajeVacio.style.display = "flex";
      } else {
        contenedor.innerHTML = "<p style='text-align:center; padding: 32px 20px; color: #94a3b8; font-size: 0.88rem; width: 100%;'>No se encontraron resultados en tu repertorio.</p>";
      }
      return;
    }
    
    if (mensajeVacio) mensajeVacio.style.display = "none";

    lista.forEach((song, index) => {
      const resolvedSong = window.resolveSong(song) || song;
      let title = (resolvedSong.title || "").trim();
      let author = (resolvedSong.author || "").trim();
      const category = (resolvedSong.category || "Entrada").trim();
      const displayCategory = window.getCategoryDisplayName ? window.getCategoryDisplayName(category) : category;

      // Sanitizar autor y título idéntico al cancionero general
      if (typeof window.cleanAuthor === "function") {
        author = window.cleanAuthor(author);
      } else {
        author = author.replace(/[()]/g, "").trim();
      }

      if (author) {
        const escAuth = author.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        title = title.replace(new RegExp(`\\s*\\(${escAuth}\\s*\\)$`, "i"), "").trim();
      } else {
        const parenMatch = title.match(/^(.*?)\s*\(([^)]+)\)$/);
        if (parenMatch) {
          title = parenMatch[1].trim();
          author = typeof window.cleanAuthor === "function" ? window.cleanAuthor(parenMatch[2]) : parenMatch[2].trim();
        }
      }

      const cover = typeof getCoverForSong === "function" ? getCoverForSong(title, resolvedSong.cover || resolvedSong.coverUrl || "") : (resolvedSong.cover || "");
      const catSlug = category.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, "");

      const coverHtml = cover ? `
        <img src="${escapeHtml(cover)}" class="song-cover-thumb" alt="${escapeHtml(title)}" loading="lazy" onerror="this.parentElement.innerHTML='<div class=\\'song-cover-fallback\\'><svg class=\\'music-icon\\' width=\\'18\\' height=\\'18\\' viewBox=\\'0 0 24 24\\' fill=\\'none\\' stroke=\\'currentColor\\' stroke-width=\\'2\\' stroke-linecap=\\'round\\' stroke-linejoin=\\'round\\'><path d=\\'M9 18V5l12-2v13\\'></path><circle cx=\\'6\\' cy=\\'18\\' r=\\'3\\'></circle><circle cx=\\'18\\' cy=\\'16\\' r=\\'3\\'></circle></svg></div>';">
      ` : `
        <div class="song-cover-fallback">
          <svg class="music-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M9 18V5l12-2v13"></path>
            <circle cx="6" cy="18" r="3"></circle>
            <circle cx="18" cy="16" r="3"></circle>
          </svg>
        </div>
      `;

      const shouldShowAuthor = !!(author && author.trim() && author.trim().toLowerCase() !== "desconocido" && author.trim().toLowerCase() !== displayCategory.toLowerCase());

      const section = document.createElement("section");
      section.className = "song song-row repertorio-song-row";
      section.dataset.index = index;
      if (resolvedSong.audio) section.dataset.audio = resolvedSong.audio;
      if (resolvedSong.youtube) section.dataset.youtube = resolvedSong.youtube;
      if (resolvedSong.tags) section.dataset.tags = resolvedSong.tags;
      if (resolvedSong.category) section.dataset.category = resolvedSong.category;
      if (resolvedSong.type) section.dataset.type = resolvedSong.type;
      section.dataset.author = author;

      // Al hacer clic en la canción se abre su letra y acordes directamente
      section.onclick = () => {
        window.abrirLetra(title, resolvedSong.lyrics, author, resolvedSong.type, resolvedSong.audio, resolvedSong.tags, lista, index, resolvedSong.youtube);
      };

      section.innerHTML = `
        <div class="song-row-container">
          <div class="song-row-left">
            ${!esBusqueda ? `
              <span class="drag-handle" title="Arrastrar para ordenar" onclick="event.stopPropagation();">
                <svg width="14" height="18" viewBox="0 0 14 18" fill="currentColor">
                  <circle cx="3" cy="3" r="1.5" />
                  <circle cx="3" cy="9" r="1.5" />
                  <circle cx="3" cy="15" r="1.5" />
                  <circle cx="11" cy="3" r="1.5" />
                  <circle cx="11" cy="9" r="1.5" />
                  <circle cx="11" cy="15" r="1.5" />
                </svg>
              </span>` : ''}
            <div class="song-cover-box">
              ${coverHtml}
            </div>
            <div class="song-main-info">
              <h2 class="song-row-title">${escapeHtml(title)}</h2>
              ${shouldShowAuthor ? `<p class="song-row-subtitle">${escapeHtml(author.trim())}</p>` : ''}
              <span class="autor song-autor-hidden" aria-hidden="true" style="display:none !important; visibility:hidden !important; height:0 !important; width:0 !important; overflow:hidden !important; position:absolute !important; opacity:0 !important; pointer-events:none !important;">${author}</span>
            </div>
          </div>
          <div class="song-row-category-col">
            <span class="category-pill-tag cat-pill-${catSlug}" title="${escapeHtml(displayCategory)}">${escapeHtml(displayCategory)}</span>
          </div>
          <div class="song-row-actions" onclick="event.stopPropagation();">
            <button type="button" class="song-action-btn btn-remove-repertorio-item" title="Quitar del repertorio" aria-label="Quitar del repertorio" onclick="borrarCancion('${escapeHtml(title.replace(/\\/g, "\\\\").replace(/'/g, "\\'"))}', '${escapeHtml(author.replace(/\\/g, "\\\\").replace(/'/g, "\\'"))}', ${index})">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <line x1="18" y1="6" x2="6" y2="18"></line>
                <line x1="6" y1="6" x2="18" y2="18"></line>
              </svg>
            </button>
          </div>
        </div>
        <div class="lyrics-hidden" style="display:none;">${sanitizeLyricsHtml(resolvedSong.lyrics)}</div>
      `;

      contenedor.appendChild(section);
    });

    if (window.lucide) window.lucide.createIcons();

    // Inicializar SortableJS si no es una búsqueda
    if (!esBusqueda && lista.length > 0) {
      const SortableLib = window.Sortable;
      if (!SortableLib) return;

      const oldSortable = SortableLib.get(contenedor);
      if (oldSortable) oldSortable.destroy();

      new SortableLib(contenedor, {
        handle: '.drag-handle',
        animation: 150,
        ghostClass: 'sortable-ghost',
        chosenClass: 'sortable-chosen',
        dragClass: 'sortable-drag',
        forceFallback: true,
        fallbackTolerance: 3,
        onStart: function() {
          contenedor.classList.add('sorting-active');
        },
        onEnd: function (evt) {
          contenedor.classList.remove('sorting-active');
          let rep = JSON.parse(localStorage.getItem("repertorio")) || [];
          const itemMovido = rep.splice(evt.oldIndex, 1)[0];
          rep.splice(evt.newIndex, 0, itemMovido);
          setActiveRepertorio(rep);
          window.touchRepertorioModified(null, false);
          
          Array.from(contenedor.children).forEach((child, i) => {
            child.dataset.index = i;
          });
        }
      });
    }

    if (typeof window.updateAllRepertoireButtons === "function") {
      window.updateAllRepertoireButtons();
    }
}

window.borrarCancion = async function(title, author = "", songIndex = null) {
  const ok = await showConfirmModal({
    title: "Eliminar canción",
    message: `¿Deseas eliminar "${title}" del repertorio?`,
    confirmText: "Eliminar",
    cancelText: "Cancelar",
    danger: true,
    icon: "trash-2"
  });
  if (!ok) return;
  let rep = JSON.parse(localStorage.getItem("repertorio")) || [];
  if (songIndex !== null && songIndex !== undefined && songIndex >= 0 && songIndex < rep.length) {
    rep.splice(songIndex, 1);
  } else {
    rep = rep.filter(s => !(s.title === title && (s.author || "").trim() === author.trim()));
  }
  setActiveRepertorio(rep);
  window.touchRepertorioModified(null, false);
  const searchInput = document.getElementById("searchRepertorioInput");
  const query = searchInput ? searchInput.value.trim() : "";
  if (query) {
    const filtrado = rep.filter(s => {
      const info = window.resolveSong(s) || s;
      return (info.title || "").toLowerCase().includes(query.toLowerCase()) || 
             (info.author || "").toLowerCase().includes(query.toLowerCase());
    });
    renderizarRepertorio(filtrado, true);
  } else {
    renderizarRepertorio(rep, false);
  }
  initSongButtons();
  if (typeof window.updateAllRepertoireButtons === "function") {
    window.updateAllRepertoireButtons();
  }
  showToast(`"${title}" eliminada del repertorio`, "info");
};

window.limpiarRepertorio = async function() {
  let rep = JSON.parse(localStorage.getItem("repertorio")) || [];
  if (rep.length === 0) return;
  const ok = await showConfirmModal({
    title: "Vaciar repertorio",
    message: "¿Estás seguro de que deseas eliminar TODAS las canciones de tu repertorio activo?",
    confirmText: "Vaciar todo",
    cancelText: "Cancelar",
    danger: true,
    icon: "alert-triangle"
  });
  if (ok) {
    setActiveRepertorio([]);
    window.touchRepertorioModified("Repertorio actual", false);
    renderizarRepertorio([]);
    initSongButtons();
    if (typeof window.updateAllRepertoireButtons === "function") {
      window.updateAllRepertoireButtons();
    }
    showToast("Repertorio vaciado con éxito", "info");
  }
};

document.getElementById("btnLimpiarRepertorio")?.addEventListener("click", () => window.limpiarRepertorio());

/* =========================================
   8.1 PERSISTENCIA DE MÚLTIPLES REPERTORIOS (GUARDADOS)
========================================= */
window.abrirGuardarRepertorio = function() {
  const rep = JSON.parse(localStorage.getItem("repertorio")) || [];
  const modal = document.getElementById("popupGuardarRepertorio");
  if (modal) {
    modal.classList.add("active");
    
    const badge = document.getElementById("saveRepertorioCountBadge");
    if (badge) {
      badge.textContent = `${rep.length} ${rep.length === 1 ? "canto seleccionado" : "cantos seleccionados"}`;
    }
    
    const input = document.getElementById("repertorioNameInput");
    if (input) {
      const ctx = window.getRepertorioContext();
      input.value = (ctx.title && ctx.title !== "Repertorio actual") ? ctx.title : "";
      setTimeout(() => input.focus(), 100);
    }
    
    if (window.lucide) {
      window.lucide.createIcons();
    }
  }
};

window.cerrarGuardarRepertorio = function() {
  const modal = document.getElementById("popupGuardarRepertorio");
  if (modal) {
    modal.classList.remove("active");
  }
};

window.cargarRepertorioEnActivo = async function(repertorioId) {
  const saved = JSON.parse(localStorage.getItem("saved_repertorios")) || [];
  const target = saved.find(r => r.id === repertorioId);
  if (!target) return;

  const currentRep = JSON.parse(localStorage.getItem("repertorio")) || [];
  if (currentRep.length > 0) {
    const ok = await showConfirmModal({
      title: "Cargar repertorio",
      message: `¿Deseas reemplazar tu repertorio activo con "${target.name}" (${target.songs.length} canciones)?`,
      confirmText: "Cargar en Activo",
      cancelText: "Cancelar",
      icon: "refresh-cw"
    });
    if (!ok) return;
  }

  setActiveRepertorio(target.songs);
  window.touchRepertorioModified(target.name, true);
  if (typeof renderizarRepertorio === "function") {
    renderizarRepertorio(target.songs);
  }
  if (typeof initSongButtons === "function") {
    initSongButtons();
  }
  window.switchRepertorioTab("activo");
  showToast(`Repertorio "${target.name}" cargado en Activo`, "success");
};

function getLiturgicalFolderPalette(rep, index) {
  const norm = (str) => (str || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  const nameNorm = norm(rep.name);
  const songs = Array.isArray(rep.songs) ? rep.songs : [];

  let songsText = "";
  songs.forEach(s => {
    const resolved = (typeof window.resolveSong === "function" ? window.resolveSong(s) : null) || (typeof s === "object" ? s : null);
    if (resolved) {
      songsText += " " + norm(resolved.title) + " " + norm(resolved.category) + " " + norm(resolved.type) + " " + norm(resolved.tags);
    } else if (typeof s === "string") {
      songsText += " " + norm(s);
    }
  });

  // Sistema de puntuación contextual
  const scores = {
    purple: 0, // Morado
    rose: 0,   // Rojo
    amber: 0,  // Amarillo / Naranja
    blue: 0,   // Celeste / Azul Mariano
    green: 0   // Verde Ordinario
  };

  // 1. Morado: Señor de los Milagros, Octubre, Nazareno, Cuaresma, Adviento, Penitencial, Difuntos, Perdón, Piedad
  const purpleKeywords = [
    'milagr', 'octubre', 'morad', 'nazaren', 'cuaresm', 'advient', 'penitenc', 'difunt', 'ceniz',
    'perdon', 'piedad', 'misericord', 'viacrucis', 'via crucis', 'dolorosa', 'triste', 'senor de los milagros'
  ];
  purpleKeywords.forEach(k => {
    if (nameNorm.includes(k)) scores.purple += 5;
    if (songsText.includes(k)) scores.purple += 1.5;
  });

  // 2. Rojo: Pascua, Pasión, Domingo de Ramos, Viernes Santo, Sangre, Cruz, Confirmación, Mártires, Resurrección
  const redKeywords = [
    'pascu', 'pasion', 'ramo', 'resurrec', 'resucit', 'viernes santo', 'cruz', 'sangre',
    'confirmac', 'martir', 'triduo', 'aleluya', 'triunfo', 'victoria', 'cordero pascual'
  ];
  redKeywords.forEach(k => {
    if (nameNorm.includes(k)) scores.rose += 5;
    if (songsText.includes(k)) scores.rose += 1.5;
  });

  // 3. Amarillo / Naranja: Pentecostés, Espíritu Santo, Navidad, Nochebuena, Reyes, Epifanía, Santísimo, Eucaristía, Corpus
  const amberKeywords = [
    'pentecost', 'espiritu', 'fuego', 'carisma', 'viento', 'navidad', 'nochebuena',
    'epifani', 'reyes', 'pesebre', 'belen', 'santism', 'santisim', 'eucarist',
    'corpus', 'hostia', 'custodia', 'adorac', 'gloria', 'luz'
  ];
  amberKeywords.forEach(k => {
    if (nameNorm.includes(k)) scores.amber += 5;
    if (songsText.includes(k)) scores.amber += 1.5;
  });

  // 4. Azul / Celeste: Virgen María, Auxiliadora, Asunción, Guadalupe, Rosario, Marianos, Inmaculada
  const blueKeywords = [
    'mari', 'virgen', 'auxiliador', 'inmaculad', 'asuncion', 'guadalup', 'fatima',
    'rosario', 'mariano', 'madre', 'magnificat', 'lourdes', 'carmen', 'reina del cielo'
  ];
  blueKeywords.forEach(k => {
    if (nameNorm.includes(k)) scores.blue += 5;
    if (songsText.includes(k)) scores.blue += 1.5;
  });

  // 5. Verde: Tiempo Ordinario, Misa Ordinaria, Misión, Envío, Esperanza, Don Bosco, Salesiano, Juvenil, Comunión
  const greenKeywords = [
    'ordinar', 'dominic', 'domingo', 'don bosco', 'salesian', 'mision', 'envi',
    'esperanz', 'reino', 'joven', 'juventud', 'valdocco', 'comun', 'verde', 'semana'
  ];
  greenKeywords.forEach(k => {
    if (nameNorm.includes(k)) scores.green += 5;
    if (songsText.includes(k)) scores.green += 1.5;
  });

  // Encontrar la categoría con mayor puntuación
  let maxScore = 0;
  let bestColor = null;
  const mapping = {
    purple: 'palette-purple',
    rose: 'palette-rose',
    amber: 'palette-amber',
    blue: 'palette-blue',
    green: 'palette-green'
  };

  for (const [key, score] of Object.entries(scores)) {
    if (score > maxScore) {
      maxScore = score;
      bestColor = mapping[key];
    }
  }

  if (bestColor && maxScore >= 2) {
    return bestColor;
  }

  // Fallback balanceado según hash del nombre + índice para mantener consistencia y variedad estética
  const FALLBACK_PALETTES = ['palette-green', 'palette-rose', 'palette-blue', 'palette-amber', 'palette-purple', 'palette-coral'];
  let hash = 0;
  const str = rep.name || "";
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash |= 0;
  }
  return FALLBACK_PALETTES[Math.abs(hash + (index || 0)) % FALLBACK_PALETTES.length];
}

window.renderizarRepertoriosGuardados = function(searchQuery = null) {
  const contenedor = document.getElementById("saved-repertorios-list");
  if (!contenedor) return;
  
  const saved = JSON.parse(localStorage.getItem("saved_repertorios")) || [];
  
  const tabCountGuardados = document.getElementById("tabCountGuardados");
  if (tabCountGuardados) tabCountGuardados.textContent = saved.length;

  const searchInput = document.getElementById("searchSavedRepertoriosInput");
  const clearBtn = document.getElementById("btnClearSavedRepSearch");
  const query = (searchQuery !== null ? searchQuery : (searchInput ? searchInput.value : "")).trim().toLowerCase();

  if (clearBtn) {
    clearBtn.style.display = query ? "flex" : "none";
  }

  // Inicializar listeners del buscador si no se han conectado
  if (searchInput && !searchInput.dataset.bound) {
    searchInput.dataset.bound = "true";
    searchInput.addEventListener("input", (e) => {
      window.renderizarRepertoriosGuardados(e.target.value);
    });
  }
  if (clearBtn && !clearBtn.dataset.bound) {
    clearBtn.dataset.bound = "true";
    clearBtn.addEventListener("click", () => {
      if (searchInput) {
        searchInput.value = "";
        window.renderizarRepertoriosGuardados("");
        searchInput.focus();
      }
    });
  }

  // Si no hay repertorios en total
  if (saved.length === 0) {
    contenedor.innerHTML = `
      <div class="saved-repertorio-empty" style="grid-column: 1 / -1; text-align: center; padding: 44px 20px; background: rgba(0, 0, 0, 0.02); border: 1px dashed #cbd5e1; border-radius: 16px;">
        <i data-lucide="folder-plus" style="width: 40px; height: 40px; color: #94a3b8; margin-bottom: 12px;"></i>
        <h3 style="font-size: 1.05rem; font-weight: 700; margin: 0 0 6px 0;">No tienes repertorios guardados</h3>
        <p style="font-size: 0.82rem; color: #64748b; max-width: 420px; margin: 0 auto 16px auto;">
          Puedes armar tu lista de cantos en la pestaña <strong>Activo</strong> y guardarla con un nombre (ej. <em>Misa Don Bosco</em>, <em>Vigilia de Navidad</em>) para reutilizarla cuando quieras.
        </p>
        <button type="button" class="btn-explore-catalog" onclick="window.switchRepertorioTab('activo')">
          <i data-lucide="music-4"></i>
          <span>Ir a Repertorio Activo</span>
        </button>
      </div>
    `;
    if (window.lucide) window.lucide.createIcons();
    return;
  }

  // Filtrar si hay búsqueda
  let displayList = saved;
  if (query) {
    const normQ = query.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    displayList = saved.filter(rep => {
      const name = (rep.name || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      if (name.includes(normQ)) return true;
      return (rep.songs || []).some(s => {
        const title = (typeof s === "string" ? s : (s.title || "")).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        return title.includes(normQ);
      });
    });
  }

  contenedor.innerHTML = "";

  if (displayList.length === 0) {
    const safeQ = query.replace(/[&<>"']/g, "");
    contenedor.innerHTML = `
      <div class="saved-repertorio-empty" style="grid-column: 1 / -1; text-align: center; padding: 40px 20px; background: rgba(0, 0, 0, 0.02); border: 1px dashed #cbd5e1; border-radius: 16px;">
        <i data-lucide="search-x" style="width: 36px; height: 36px; color: #94a3b8; margin-bottom: 10px;"></i>
        <h3 style="font-size: 1rem; font-weight: 700; margin: 0 0 6px 0;">No se encontraron repertorios</h3>
        <p style="font-size: 0.82rem; color: #64748b; margin: 0 auto 14px auto;">
          No hay resultados para "<strong>${safeQ}</strong>".
        </p>
        <button type="button" class="btn-clean-saved-filter" onclick="const el=document.getElementById('searchSavedRepertoriosInput'); if(el){el.value=''; window.renderizarRepertoriosGuardados('');}">
          <span>Ver todos los repertorios</span>
        </button>
      </div>
    `;
    if (window.lucide) window.lucide.createIcons();
    return;
  }

  displayList.forEach((rep, idx) => {
    const card = document.createElement("div");
    card.className = "saved-repertorio-card";
    
    const countText = rep.songs.length === 1 ? "1 canción" : `${rep.songs.length} canciones`;

    // Fecha del día en que se guardó
    let displayDate = rep.date;
    if (!displayDate && rep.id && !isNaN(Number(rep.id))) {
      displayDate = new Date(Number(rep.id)).toLocaleDateString('es-ES', {
        day: 'numeric',
        month: 'short',
        year: 'numeric'
      });
    }
    if (!displayDate) {
      displayDate = new Date().toLocaleDateString('es-ES', {
        day: 'numeric',
        month: 'short',
        year: 'numeric'
      });
    }

    const paletteClass = getLiturgicalFolderPalette(rep, idx);
    const safeName = escapeHtml(rep.name || "Repertorio");

    card.innerHTML = `
      <div class="saved-rep-card-top">
        <div class="saved-repertorio-icon-box ${paletteClass}">
          <i data-lucide="folder"></i>
        </div>
        <div class="saved-rep-info-col">
          <div class="saved-repertorio-name" title="${safeName}">${safeName}</div>
          <div class="saved-rep-meta-line count-line">
            <i data-lucide="music-2"></i>
            <span>${countText}</span>
          </div>
          <div class="saved-rep-meta-line date-line">
            <i data-lucide="calendar"></i>
            <span>${displayDate}</span>
          </div>
        </div>
        <div class="saved-rep-menu-wrapper" onclick="event.stopPropagation();">
          <button type="button" class="btn-saved-rep-options" title="Opciones" aria-label="Opciones del repertorio">
            <i data-lucide="more-horizontal"></i>
          </button>
          <div class="saved-rep-options-dropdown" style="display: none;">
            <button type="button" class="saved-rep-dropdown-item opt-share">
              <i data-lucide="share-2"></i>
              <span>Compartir</span>
            </button>
            <button type="button" class="saved-rep-dropdown-item opt-delete danger">
              <i data-lucide="trash-2"></i>
              <span>Eliminar</span>
            </button>
          </div>
        </div>
      </div>
    `;

    card.onclick = () => window.abrirVerRepertorio(rep.id);

    const btnMore = card.querySelector(".btn-saved-rep-options");
    const dropdown = card.querySelector(".saved-rep-options-dropdown");

    if (btnMore && dropdown) {
      btnMore.onclick = (e) => {
        e.stopPropagation();
        const isShown = dropdown.style.display === "flex";
        // Cerrar todos los demás menús y restablecer z-index de todas las tarjetas
        document.querySelectorAll(".saved-rep-options-dropdown").forEach(d => (d.style.display = "none"));
        document.querySelectorAll(".saved-repertorio-card").forEach(c => {
          c.classList.remove("menu-open");
          c.style.zIndex = "";
        });

        if (!isShown) {
          dropdown.style.display = "flex";
          card.classList.add("menu-open");
          card.style.zIndex = "100";
        }
      };
    }

    const btnShare = card.querySelector(".opt-share");
    if (btnShare) {
      btnShare.onclick = (e) => {
        e.stopPropagation();
        if (dropdown) dropdown.style.display = "none";
        card.classList.remove("menu-open");
        card.style.zIndex = "";
        window.compartirRepertorioId(rep.id);
      };
    }

    const btnDelete = card.querySelector(".opt-delete");
    if (btnDelete) {
      btnDelete.onclick = (e) => {
        e.stopPropagation();
        if (dropdown) dropdown.style.display = "none";
        card.classList.remove("menu-open");
        card.style.zIndex = "";
        window.eliminarRepertorioGuardado(rep.id);
      };
    }

    contenedor.appendChild(card);
  });
  
  // Cerrar al hacer clic en cualquier otra parte
  if (!window._savedRepDropdownCloseBound) {
    document.addEventListener("click", () => {
      document.querySelectorAll(".saved-rep-options-dropdown").forEach(d => (d.style.display = "none"));
      document.querySelectorAll(".saved-repertorio-card").forEach(c => {
        c.classList.remove("menu-open");
        c.style.zIndex = "";
      });
    });
    window._savedRepDropdownCloseBound = true;
  }

  if (window.lucide) window.lucide.createIcons();
};

window.currentSavedRepertorioId = null;
window.editSavedRepertorioMode = false;
window.rawCatalogSongs = [];

// Recuperación instantánea del catálogo desde almacenamiento local si no hay internet
try {
  const localCachedCatalog = JSON.parse(localStorage.getItem("voxdei_cached_songs_catalog") || "[]");
  if (Array.isArray(localCachedCatalog) && localCachedCatalog.length > 0) {
    window.rawCatalogSongs = localCachedCatalog;
    console.log(`[Offline] Catálogo precargado de inmediato (${localCachedCatalog.length} cantos).`);
  }
} catch (e) {
  // Copia local ilegible o bloqueada: se espera al catálogo normal
}

// Precarga y actualización automática del catálogo JSON (con respaldo local offline)
fetchCatalogOnce()
  .then(data => {
    // El catálogo del sitio solo se usa mientras no exista una copia que haya venido de la nube
    if (Array.isArray(data) && data.length > 0 && !catalogFromCloud && !localStorage.getItem(CATALOG_VERSION_KEY)) {
      window.rawCatalogSongs = data;
      persistCatalogCache(data);
    }
  })
  .catch(err => console.warn("Pre-fetch catalog offline:", err));

function getGlobalSongsList() {
  let list = [];
  if (Array.isArray(window.rawCatalogSongs) && window.rawCatalogSongs.length > 0) {
    list = [...window.rawCatalogSongs];
  } else {
    let source = (typeof allSongs !== "undefined" && allSongs && allSongs.length > 0) ? allSongs : window.allSongs;
    if (!source || source.length === 0) {
      source = Array.from(document.querySelectorAll("#songsContainer .song"));
    }
    if (!source || source.length === 0) {
      source = Array.from(document.querySelectorAll(".song:not(.saved-rep-song-row):not(.add-songs-modal-row)"));
    }
    list = source.map(songSection => {
      if (!songSection) return null;
      if (songSection.title && !songSection.tagName) return songSection;
      const info = typeof window.getSongInfo === "function" ? window.getSongInfo(songSection) : { title: "", author: "", id: "" };
      const lyrics = songSection.querySelector(".lyrics-hidden, .lyrics, .lyrics1, .letra-content, .letra, pre")?.innerHTML.trim() || "";
      const type = songSection.dataset?.type || "";
      const rawAudio = songSection.dataset?.audio || "";
      let youtube = songSection.dataset?.youtube || "";
      let audio = rawAudio;
      if (!youtube && typeof window.isYouTubeUrl === "function" && window.isYouTubeUrl(rawAudio)) {
        youtube = rawAudio;
        audio = "";
      }
      const tags = songSection.dataset?.tags || (typeof window.getSongTag === "function" ? window.getSongTag(songSection) : "") || "";
      const category = songSection.dataset?.category || "";
      return { id: info.id || songSection.dataset?.id, title: info.title, author: info.author, lyrics, type, audio, youtube, tags, category, cover: songSection.dataset?.cover || "" };
    }).filter(s => s && s.title);
  }

  // Último recurso: la copia local del catálogo (por ejemplo, sin conexión y antes de que cargue la página)
  if (list.length === 0) {
    const cached = readLocalJSON(CATALOG_CACHE_KEY, []);
    if (Array.isArray(cached)) list = [...cached];
  }

  return list;
}
window.getGlobalSongsList = getGlobalSongsList;

window.resolveSong = function(storedSong) {
  if (!storedSong) return null;
  const globalList = getGlobalSongsList();
  if (!globalList || globalList.length === 0) {
    return storedSong;
  }

  const sTitle = (storedSong.title || "").toLowerCase().trim();
  const sAuthor = (storedSong.author || "").toLowerCase().trim();

  // 1. Coincidencia exacta por título y autor (la prioridad absoluta y más segura de todas)
  if (sTitle) {
    const match = globalList.find(s => 
      s.title.toLowerCase().trim() === sTitle &&
      (s.author || "").toLowerCase().trim() === sAuthor
    );
    if (match) return match;
  }

  // 2. Coincidencia por ID estable (para cuando cambien sutilmente los títulos)
  if (storedSong.id) {
    // Evitar usar IDs genéricos/viejos que causan colisiones en repertorios previos
    const rawId = storedSong.id.toLowerCase().trim();
    const isGenericId = ["letra", "letra marianos", "letra mariano", "letra adoracion", "letra el profeta", "letra tantum ergo"].some(gen => rawId.includes(gen));
    if (!isGenericId) {
      const idMatch = globalList.find(s => s.id === storedSong.id);
      if (idMatch) return idMatch;
    }
  }

  // 3. Fallback por título solamente
  if (sTitle) {
    const titleMatch = globalList.find(s => 
      s.title.toLowerCase().trim() === sTitle
    );
    if (titleMatch) return titleMatch;
  }

  return storedSong;
};

window.eliminarCantoDeRepertorioGuardado = async function(repertorioId, songIndex) {
  const saved = JSON.parse(localStorage.getItem("saved_repertorios")) || [];
  const target = saved.find(r => r.id === repertorioId);
  if (!target) return;

  const songName = target.songs[songIndex]?.title || "este canto";
  const ok = await showConfirmModal({
    title: "Quitar canto",
    message: `¿Estás seguro de que deseas quitar "${songName}" de este repertorio?`,
    confirmText: "Quitar",
    cancelText: "Cancelar",
    danger: true,
    icon: "trash-2"
  });
  if (ok) {
    target.songs.splice(songIndex, 1);
    window.saveLocalAndCloudRepertorios(saved);
    window.renderizarRepertoriosGuardados(); // Actualiza contadores en la lista principal
    window.renderVerRepertorioDetalle();    // Re-renderiza detalle
    showToast(`"${songName}" quitada del repertorio`, "info");
  }
};

window.agregarCantoARepertorioGuardado = function(songData) {
  const id = window.currentSavedRepertorioId;
  const saved = JSON.parse(localStorage.getItem("saved_repertorios")) || [];
  const target = saved.find(r => r.id === id);
  if (!target) return;

  // Comprobar existencia con máxima precisión (ID estable si está disponible, o título + autor como fallback)
  const existe = target.songs.some(s => 
    (s.id && songData.id && s.id === songData.id) || 
    (!s.id && !songData.id && s.title === songData.title && (s.author || "").trim() === (songData.author || "").trim())
  );
  if (existe) {
    showToast(`"${songData.title}" ya está en este repertorio.`, "warning");
    return;
  }

  target.songs.push(songData);
  window.saveLocalAndCloudRepertorios(saved);
  window.renderizarRepertoriosGuardados(); // Actualiza la lista principal
  window.renderVerRepertorioDetalle();    // Actualiza el detalle
  
  // Limpiar/actualizar resultados rápidos de búsqueda
  const searchInput = document.getElementById("savedRepSongSearchInput");
  if (searchInput) {
    window.buscarCancionesParaRepertorioGuardado(searchInput.value);
  }
};

window.selectedSavedRepCategory = "";

window.renderSavedRepCategoryChips = function() {
  const chipsContainer = document.getElementById("savedRepCategoryFilters");
  if (!chipsContainer) return;
  const searchInput = document.getElementById("savedRepSongSearchInput");
  chipsContainer.innerHTML = MODAL_CATEGORIES.map(cat => {
    const isSelected = (window.selectedSavedRepCategory === cat.key) || (!window.selectedSavedRepCategory && cat.key === "todos");
    return `<button type="button" class="saved-rep-cat-chip ${isSelected ? 'active' : ''}" data-cat="${cat.key}">${cat.label}</button>`;
  }).join("");

  chipsContainer.querySelectorAll(".saved-rep-cat-chip").forEach(btn => {
    btn.onclick = (e) => {
      e.preventDefault();
      const catKey = btn.dataset.cat;
      window.selectedSavedRepCategory = catKey === "todos" ? "" : catKey;
      window.renderSavedRepCategoryChips();
      const q = searchInput ? searchInput.value : "";
      window.buscarCancionesParaRepertorioGuardado(q);
    };
  });
};

window.buscarCancionesParaRepertorioGuardado = function(query = "") {
  const container = document.getElementById("savedRepSongSearchResults");
  if (!container) return;

  const cleanQuery = (query || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();

  const allAvailable = typeof getGlobalSongsList === "function" ? getGlobalSongsList() : [];

  let filtradas = allAvailable;

  if (window.selectedSavedRepCategory && window.selectedSavedRepCategory !== "todos") {
    filtradas = filtradas.filter(song => {
      return window.matchesSavedRepModalCategory(song.category, window.selectedSavedRepCategory);
    });
  }

  if (cleanQuery) {
    filtradas = filtradas.filter(song => {
      const titleClean = (song.title || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      const authorClean = (song.author || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      const lyricsClean = (song.lyrics || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      return titleClean.includes(cleanQuery) || authorClean.includes(cleanQuery) || lyricsClean.includes(cleanQuery);
    });
  }

  if (filtradas.length === 0) {
    container.innerHTML = `<p style="padding: 14px; text-align: center; color: #888; font-size: 0.85rem;">No se encontraron canciones.</p>`;
    container.style.display = "block";
    return;
  }

  container.innerHTML = "";
  container.style.display = "block";

  filtradas.slice(0, 40).forEach(song => {
    const item = document.createElement("div");
    item.className = "saved-rep-search-item";

    const info = document.createElement("div");
    info.className = "saved-rep-search-info";
    info.innerHTML = `
      <span class="saved-rep-search-title">${escapeHtml(song.title)}</span>
      <span class="saved-rep-search-meta">${song.author ? escapeHtml(song.author) : "Desconocido"}</span>
    `;

    const addBtn = document.createElement("button");
    addBtn.className = "btn-modal-add-icon";
    addBtn.innerHTML = `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>`;
    addBtn.title = "Añadir";
    
    addBtn.onclick = () => {
      window.agregarCantoARepertorioGuardado(song);
    };

    item.appendChild(info);
    item.appendChild(addBtn);
    container.appendChild(item);
  });

  if (window.lucide) window.lucide.createIcons();
};

window.renderVerRepertorioDetalle = function() {
  const id = window.currentSavedRepertorioId;
  const saved = JSON.parse(localStorage.getItem("saved_repertorios")) || [];
  const target = saved.find(r => r.id === id);
  if (!target) return;

  const detailSection = document.getElementById("saved-repertorio-detail");
  const mainSection = document.getElementById("saved-repertorios-main");
  const title = document.getElementById("saved-repertorio-detail-title");
  const titleInput = document.getElementById("inputEditSavedRepTitle");
  const countBadge = document.getElementById("saved-repertorio-detail-count");
  const dateBadge = document.getElementById("saved-repertorio-detail-date");
  const container = document.getElementById("saved-repertorio-detail-list");

  if (!detailSection || !mainSection || !container) return;

  // Manejo del título (editable en modo edición unificado con el botón general de Editar)
  if (window.editSavedRepertorioMode) {
    if (title) title.style.display = "none";
    if (titleInput) {
      titleInput.style.display = "block";
      titleInput.value = target.name;
      setTimeout(() => titleInput.focus(), 50);
    }
  } else {
    if (titleInput && titleInput.style.display !== "none" && titleInput.value.trim()) {
      target.name = titleInput.value.trim();
      window.saveLocalAndCloudRepertorios(saved);
      window.renderizarRepertoriosGuardados();
    }
    if (title) {
      title.style.display = "block";
      title.textContent = target.name;
      title.style.cursor = "default";
      title.title = target.name;
      title.onclick = null;
    }
    if (titleInput) titleInput.style.display = "none";
  }

  // Fecha del repertorio
  if (dateBadge) {
    let displayDate = target.date || "";
    if (!displayDate) {
      displayDate = new Date(parseInt(target.id) || Date.now()).toLocaleDateString('es-ES', {
        day: 'numeric',
        month: 'short',
        year: 'numeric'
      });
    }
    dateBadge.textContent = displayDate;
  }

  // Contador de canciones
  if (countBadge) {
    const count = target.songs.length;
    countBadge.textContent = `${count} ${count === 1 ? 'canción' : 'canciones'}`;
  }

  // Botón Editar principal (elegante en tono verde esmeralda profesional)
  const btnRename = document.getElementById("btnRenameSavedRepertorio");
  if (btnRename) {
    if (window.editSavedRepertorioMode) {
      btnRename.innerHTML = `<i data-lucide="check"></i> <span class="btn-edit-text-label">Listo</span>`;
      btnRename.title = "Guardar cambios y terminar edición";
      btnRename.className = "btn-rep-detail-action btn-edit-saved-rep-primary editing-active";
    } else {
      btnRename.innerHTML = `<i data-lucide="edit-3"></i> <span class="btn-edit-text-label">Editar</span>`;
      btnRename.title = "Editar nombre y canciones";
      btnRename.className = "btn-rep-detail-action btn-edit-saved-rep-primary";
    }

    btnRename.onclick = (e) => {
      e.preventDefault();
      if (window.editSavedRepertorioMode) {
        const inp = document.getElementById("inputEditSavedRepTitle");
        if (inp && inp.value.trim()) {
          target.name = inp.value.trim();
          window.saveLocalAndCloudRepertorios(saved);
          window.renderizarRepertoriosGuardados();
        }
      }
      window.editSavedRepertorioMode = !window.editSavedRepertorioMode;
      window.renderVerRepertorioDetalle();
    };
  }

  // Menú de 3 puntos (Compartir y Eliminar)
  const btnMore = document.getElementById("btnSavedRepDetailMore");
  const dropdownMore = document.getElementById("savedRepDetailMoreDropdown");
  if (btnMore && dropdownMore) {
    btnMore.onclick = (e) => {
      e.stopPropagation();
      const isVisible = dropdownMore.style.display === "flex";
      dropdownMore.style.display = isVisible ? "none" : "flex";
    };

    if (!btnMore.dataset.bound) {
      document.addEventListener("click", () => {
        if (dropdownMore) dropdownMore.style.display = "none";
      });
      btnMore.dataset.bound = "true";
    }
  }

  const btnShare = document.getElementById("btnCompartirRepertorio");
  if (btnShare) {
    btnShare.onclick = (e) => {
      e.stopPropagation();
      if (dropdownMore) dropdownMore.style.display = "none";
      window.compartirRepertorioId(id);
    };
  }

  const btnDelete = document.getElementById("btnDeleteCurrentSavedRepertorio");
  if (btnDelete) {
    btnDelete.onclick = (e) => {
      e.stopPropagation();
      if (dropdownMore) dropdownMore.style.display = "none";
      window.eliminarRepertorioGuardado(id);
    };
  }

  container.innerHTML = "";

  if (target.songs.length === 0) {
    container.innerHTML = `<p style="text-align: center; color: #888; padding: 32px 20px; font-family: 'Poppins', sans-serif; font-size: 0.9rem;">Este repertorio aún no tiene canciones.${window.editSavedRepertorioMode ? ' Pulsa <strong>Agregar canciones</strong> abajo para seleccionarlas.' : ''}</p>`;
  } else {
    target.songs.forEach((song, idx) => {
      const resolvedSong = window.resolveSong(song) || song;
      const section = document.createElement("section");
      section.className = "song song-row repertorio-song-row saved-rep-song-row";
      section.dataset.index = idx;
      section.dataset.idx = idx;

      const cleanAuthor = window.cleanAuthor ? window.cleanAuthor(resolvedSong.author) : (resolvedSong.author || "").replace(/[()]/g, "").trim();
      const category = (resolvedSong.category || "Entrada").trim();
      const catSlug = category.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, "");
      const displayCategory = window.getCategoryDisplayName ? window.getCategoryDisplayName(category) : category;

      section.innerHTML = `
        <div class="song-row-container">
          <div class="song-row-left">
            ${window.editSavedRepertorioMode ? `
              <span class="drag-handle saved-rep-drag-handle" title="Arrastrar para ordenar" onclick="event.stopPropagation();">
                <svg width="14" height="18" viewBox="0 0 14 18" fill="currentColor">
                  <circle cx="3" cy="3" r="1.5" />
                  <circle cx="3" cy="9" r="1.5" />
                  <circle cx="3" cy="15" r="1.5" />
                  <circle cx="11" cy="3" r="1.5" />
                  <circle cx="11" cy="9" r="1.5" />
                  <circle cx="11" cy="15" r="1.5" />
                </svg>
              </span>
            ` : ''}
            <div class="song-cover-box saved-rep-number-squircle">
              <span class="song-cover-number">${idx + 1}</span>
            </div>
            <div class="song-main-info">
              <h2 class="song-row-title">${escapeHtml(resolvedSong.title)}</h2>
              ${cleanAuthor ? `<p class="song-row-subtitle">${escapeHtml(cleanAuthor)}</p>` : ''}
            </div>
          </div>
          <div class="song-row-right-cluster">
            <div class="song-row-category-col saved-rep-cat-col">
              <span class="category-pill-tag cat-pill-${catSlug}" title="${escapeHtml(displayCategory)}">${escapeHtml(displayCategory)}</span>
            </div>
            ${window.editSavedRepertorioMode ? `
              <div class="song-row-actions" onclick="event.stopPropagation();">
                <button type="button" class="song-action-btn btn-remove-repertorio-item btn-remove-saved-song" title="Quitar del repertorio" aria-label="Quitar del repertorio">
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                  </svg>
                </button>
              </div>
            ` : ''}
          </div>
        </div>
      `;

      // En modo normal, clic en la fila abre la letra
      if (!window.editSavedRepertorioMode) {
        section.style.cursor = "pointer";
        section.onclick = (e) => {
          e.preventDefault();
          const latestSong = window.resolveSong(song) || song;
          window.abrirLetra(latestSong.title, latestSong.lyrics, latestSong.author, latestSong.type, latestSong.audio, latestSong.tags, target.songs, idx, latestSong.youtube);
        };
      }

      // Listener para eliminar canto en modo edición
      const removeBtn = section.querySelector(".btn-remove-saved-song");
      if (removeBtn) {
        removeBtn.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          window.eliminarCantoDeRepertorioGuardado(id, idx);
        };
      }

      container.appendChild(section);
    });

    // Inicializar SortableJS para reordenación interactiva en modo edición
    if (window.editSavedRepertorioMode && window.Sortable) {
      const oldSortable = window.Sortable.get(container);
      if (oldSortable) oldSortable.destroy();

      new window.Sortable(container, {
        handle: '.saved-rep-drag-handle',
        animation: 150,
        ghostClass: 'sortable-ghost',
        chosenClass: 'sortable-chosen',
        dragClass: 'sortable-drag',
        forceFallback: true,
        fallbackTolerance: 3,
        onEnd: function() {
          const items = Array.from(container.querySelectorAll(".saved-rep-song-row"));
          const newSongs = items.map(item => {
            const oldIdx = parseInt(item.dataset.idx, 10);
            return target.songs[oldIdx];
          }).filter(Boolean);

          target.songs = newSongs;
          window.saveLocalAndCloudRepertorios(saved);
          window.renderizarRepertoriosGuardados();
          window.renderVerRepertorioDetalle();
        }
      });
    }
  }

  // El botón "Agregar canciones" SOLO es visible en MODO EDICIÓN
  const addActionWrapper = document.getElementById("savedRepAddActionWrapper");
  if (addActionWrapper) {
    addActionWrapper.style.display = window.editSavedRepertorioMode ? "block" : "none";
  }

  // Conectar apertura del modal emergente para agregar canciones
  const cardTrigger = document.getElementById("cardTriggerAddSongs");
  if (cardTrigger && !cardTrigger.dataset.bound) {
    cardTrigger.onclick = () => {
      window.abrirModalAgregarCancionesGuardadas();
    };
    cardTrigger.dataset.bound = "true";
  }

  if (window.lucide) window.lucide.createIcons();
};

const MODAL_CATEGORIES = [
  { label: "Todos", key: "todos" },
  { label: "Entrada", key: "Entrada" },
  { label: "Penitencial", key: "Penitencial" },
  { label: "Gloria", key: "Gloria" },
  { label: "Aclamación", key: "Aclamacion" },
  { label: "Ofertorio", key: "Ofertorio" },
  { label: "Santo", key: "Santo" },
  { label: "Padre Nuestro", key: "PadreNuestro" },
  { label: "Cordero", key: "Cordero" },
  { label: "Comunión", key: "Comunión" },
  { label: "Meditación y Adoración", key: "AdoracionMeditacion" },
  { label: "Salida y Envío", key: "EnvioSalida" },
  { label: "Marianos", key: "Marianos" },
  { label: "Salesianos", key: "Salesianos" },
  { label: "Cuaresma", key: "Cuaresma" },
  { label: "Pascua", key: "Pascua" },
  { label: "Espíritu Santo", key: "EspirituSanto" },
  { label: "Adviento y Navidad", key: "Adviento" },
  { label: "Himnos y Salmos", key: "HimnosSalmos" },
  { label: "Contemporáneo", key: "Contemporáneo" }
];

window.matchesSavedRepModalCategory = function(songCategory, filterKey) {
  if (!filterKey || filterKey === "todos") return true;
  const sCat = (songCategory || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, "");
  const fKey = (filterKey || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, "");
  return sCat === fKey || sCat.includes(fKey) || fKey.includes(sCat);
};

window.abrirModalAgregarCancionesGuardadas = async function() {
  const modal = document.getElementById("popupAddSongsSavedModal");
  if (!modal) return;

  // Precargar catálogo de canciones si aún no está disponible
  if (!window.rawCatalogSongs || window.rawCatalogSongs.length === 0) {
    try {
      const data = await fetchCatalogOnce();
      if (Array.isArray(data) && data.length > 0) {
        window.rawCatalogSongs = data;
      }
    } catch (e) {
      console.warn("No se pudo cargar el catálogo para agregar canciones:", e);
    }
  }

  modal.style.display = "flex";
  modal.classList.add("active");
  document.body.style.overflow = "hidden";

  const closeBtn = document.getElementById("closeAddSongsSavedModal");
  if (closeBtn && !closeBtn.dataset.bound) {
    closeBtn.onclick = () => window.cerrarModalAgregarCancionesGuardadas();
    closeBtn.dataset.bound = "true";
  }

  if (!modal.dataset.boundBackdrop) {
    modal.addEventListener("click", (e) => {
      if (e.target === modal) window.cerrarModalAgregarCancionesGuardadas();
    });
    modal.dataset.boundBackdrop = "true";
  }

  if (!window.modalSavedRepEscBound) {
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        const m = document.getElementById("popupAddSongsSavedModal");
        if (m && m.style.display !== "none") {
          window.cerrarModalAgregarCancionesGuardadas();
        }
      }
    });
    window.modalSavedRepEscBound = true;
  }

  const searchInput = document.getElementById("inputAddSongsModalSearch");
  const clearBtn = document.getElementById("btnClearAddSongsModalSearch");
  if (searchInput) {
    searchInput.value = "";
    if (clearBtn) clearBtn.style.display = "none";
    if (!searchInput.dataset.bound) {
      searchInput.addEventListener("input", (e) => {
        if (clearBtn) clearBtn.style.display = e.target.value ? "flex" : "none";
        window.renderAddSongsModalSongList(e.target.value);
      });
      searchInput.dataset.bound = "true";
    }
  }

  if (clearBtn && !clearBtn.dataset.bound) {
    clearBtn.addEventListener("click", () => {
      if (searchInput) {
        searchInput.value = "";
        clearBtn.style.display = "none";
        window.renderAddSongsModalSongList("");
        searchInput.focus();
      }
    });
    clearBtn.dataset.bound = "true";
  }

  window.selectedAddSongsModalCategory = "";
  window.renderAddSongsModalCategoryChips();
  window.renderAddSongsModalSongList("");
  if (searchInput) setTimeout(() => searchInput.focus(), 60);
};

window.cerrarModalAgregarCancionesGuardadas = function() {
  const modal = document.getElementById("popupAddSongsSavedModal");
  if (modal) {
    modal.style.display = "none";
    modal.classList.remove("active");
  }
  document.body.style.overflow = "";
};

window.renderAddSongsModalCategoryChips = function() {
  const container = document.getElementById("addSongsModalCategoryChips");
  if (!container) return;
  const searchInput = document.getElementById("inputAddSongsModalSearch");

  // Flechas de navegación para PC
  const leftBtn = document.getElementById("modalCatLeftBtn");
  const rightBtn = document.getElementById("modalCatRightBtn");
  if (leftBtn && !leftBtn.dataset.bound) {
    leftBtn.onclick = (e) => {
      e.preventDefault();
      container.scrollBy({ left: -220, behavior: "smooth" });
    };
    leftBtn.dataset.bound = "true";
  }
  if (rightBtn && !rightBtn.dataset.bound) {
    rightBtn.onclick = (e) => {
      e.preventDefault();
      container.scrollBy({ left: 220, behavior: "smooth" });
    };
    rightBtn.dataset.bound = "true";
  }

  container.innerHTML = MODAL_CATEGORIES.map(cat => {
    const isSelected = (window.selectedAddSongsModalCategory === cat.key) || (!window.selectedAddSongsModalCategory && cat.key === "todos");
    return `<button type="button" class="saved-rep-cat-chip ${isSelected ? 'active' : ''}" data-cat="${cat.key}">${cat.label}</button>`;
  }).join("");

  container.querySelectorAll(".saved-rep-cat-chip").forEach(btn => {
    btn.onclick = (e) => {
      e.preventDefault();
      const catKey = btn.dataset.cat;
      window.selectedAddSongsModalCategory = catKey === "todos" ? "" : catKey;
      window.renderAddSongsModalCategoryChips();
      
      // Centrar automáticamente la categoría seleccionada para que nunca se quede cortada
      setTimeout(() => {
        const activeBtn = container.querySelector(".saved-rep-cat-chip.active");
        if (activeBtn) {
          activeBtn.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
        }
      }, 30);

      window.renderAddSongsModalSongList(searchInput ? searchInput.value : "");
    };
  });
};

window.renderAddSongsModalSongList = function(query = "") {
  const listContainer = document.getElementById("addSongsModalSongList");
  if (!listContainer) return;

  const id = window.currentSavedRepertorioId;
  const saved = JSON.parse(localStorage.getItem("saved_repertorios")) || [];
  const target = saved.find(r => r.id === id);
  const currentSongs = target ? target.songs : [];

  const rawQuery = (query || "").trim();
  const cleanQuery = rawQuery.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  const qWords = cleanQuery.split(/\s+/).filter(Boolean);

  const allAvailable = typeof getGlobalSongsList === "function" ? getGlobalSongsList() : [];
  let filtradas = allAvailable;

  // Filtrado por categoría si se seleccionó un chip específico
  if (window.selectedAddSongsModalCategory && window.selectedAddSongsModalCategory !== "todos") {
    filtradas = filtradas.filter(song => {
      return window.matchesSavedRepModalCategory(song.category, window.selectedAddSongsModalCategory);
    });
  }

  // Motor de búsqueda con filtro jerárquico estricto:
  // 1° Título de la canción, 2° Autor, 3° Categoría, 4° Letra
  if (qWords.length > 0) {
    const scoredSongs = [];
    filtradas.forEach(song => {
      const titleClean = (song.title || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
      const authorClean = (song.author || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
      const categoryClean = (song.category || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
      const categoryDisp = (window.getCategoryDisplayName ? window.getCategoryDisplayName(song.category) : "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
      const lyricsClean = (song.lyrics || "").replace(/<[^>]*>/g, " ").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();

      const haystack = `${titleClean} ${authorClean} ${categoryClean} ${categoryDisp} ${lyricsClean}`;
      const matchesAllWords = qWords.every(word => haystack.includes(word));
      if (!matchesAllWords) return;

      let score = 0;

      // 1. TÍTULO (Tier 100,000+)
      if (titleClean === cleanQuery) {
        score += 200000;
      } else if (titleClean.startsWith(cleanQuery)) {
        score += 150000;
      } else if (titleClean.includes(cleanQuery)) {
        score += 120000;
      } else if (qWords.every(w => titleClean.includes(w))) {
        score += 100000;
      } else {
        const titleWords = titleClean.split(/[\s,.\-!¡?¿]+/);
        let titleCount = 0;
        qWords.forEach(w => {
          if (titleWords.includes(w)) titleCount++;
          else if (titleWords.some(tw => tw.includes(w))) titleCount += 0.5;
        });
        score += titleCount * 25000;
      }

      // 2. AUTOR (Tier 20,000+)
      if (authorClean === cleanQuery) {
        score += 40000;
      } else if (authorClean.startsWith(cleanQuery)) {
        score += 30000;
      } else if (authorClean.includes(cleanQuery)) {
        score += 25000;
      } else if (qWords.every(w => authorClean.includes(w))) {
        score += 20000;
      } else {
        const authorWords = authorClean.split(/[\s,.\-!¡?¿]+/);
        let authorCount = 0;
        qWords.forEach(w => {
          if (authorWords.includes(w)) authorCount++;
          else if (authorWords.some(aw => aw.includes(w))) authorCount += 0.5;
        });
        score += authorCount * 5000;
      }

      // 3. CATEGORÍA (Tier 5,000+)
      if (categoryClean.includes(cleanQuery) || categoryDisp.includes(cleanQuery)) {
        score += 8000;
      } else if (qWords.some(w => categoryClean.includes(w) || categoryDisp.includes(w))) {
        score += 4000;
      }

      // 4. LETRA (Tier < 2,000)
      if (lyricsClean.includes(cleanQuery)) {
        score += 500;
      }
      let lyricsCount = 0;
      qWords.forEach(w => {
        if (lyricsClean.includes(w)) lyricsCount++;
      });
      score += lyricsCount * 20;

      scoredSongs.push({ song, score });
    });

    scoredSongs.sort((a, b) => b.score - a.score);
    filtradas = scoredSongs.map(item => item.song);
  }

  listContainer.innerHTML = "";

  if (filtradas.length === 0) {
    listContainer.innerHTML = `<p style="padding: 24px; text-align: center; color: #888; font-size: 0.88rem; width: 100%;">No se encontraron canciones.</p>`;
    return;
  }

  filtradas.slice(0, 60).forEach(song => {
    const isAlreadyAdded = currentSongs.some(s => 
      (s.id && song.id && s.id === song.id) || 
      (!s.id && !song.id && s.title === song.title && (s.author || "").trim() === (song.author || "").trim())
    );

    const cleanAuthor = window.cleanAuthor ? window.cleanAuthor(song.author) : (song.author || "").replace(/[()]/g, "").trim();

    const row = document.createElement("section");
    row.className = "song song-row add-songs-modal-row";

    // Fila sencilla y limpia sin etiquetas de categoría visibles
    row.innerHTML = `
      <div class="song-row-container">
        <div class="song-row-left">
          <div class="song-cover-box">
            <svg class="music-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M9 18V5l12-2v13"></path>
              <circle cx="6" cy="18" r="3"></circle>
              <circle cx="18" cy="16" r="3"></circle>
            </svg>
          </div>
          <div class="song-main-info">
            <h2 class="song-row-title">${escapeHtml(song.title)}</h2>
            ${cleanAuthor ? `<p class="song-row-subtitle">${escapeHtml(cleanAuthor)}</p>` : ''}
          </div>
        </div>
        <div class="song-row-actions" onclick="event.stopPropagation();">
          <button type="button" class="song-action-btn btn-modal-add-icon ${isAlreadyAdded ? 'already-added' : ''}" title="${isAlreadyAdded ? 'Ya está en este repertorio' : 'Añadir al repertorio'}" aria-label="Añadir al repertorio">
            ${isAlreadyAdded ? `
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="20 6 9 17 4 12"></polyline>
              </svg>
            ` : `
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <line x1="12" y1="5" x2="12" y2="19"></line>
                <line x1="5" y1="12" x2="19" y2="12"></line>
              </svg>
            `}
          </button>
        </div>
      </div>
    `;

    const addBtn = row.querySelector(".btn-modal-add-icon");
    if (addBtn && !isAlreadyAdded) {
      addBtn.onclick = (e) => {
        e.stopPropagation();
        window.agregarCantoARepertorioGuardado(song);
        window.renderAddSongsModalSongList(query);
      };
    }

    if (!isAlreadyAdded) {
      row.style.cursor = "pointer";
      row.onclick = () => {
        window.agregarCantoARepertorioGuardado(song);
        window.renderAddSongsModalSongList(query);
      };
    }

    listContainer.appendChild(row);
  });
  if (window.lucide) window.lucide.createIcons();
};

window.abrirVerRepertorio = function(id) {
  window.currentSavedRepertorioId = id;
  window.editSavedRepertorioMode = false;
  window.selectedSavedRepCategory = "";

  const chevron = document.getElementById("chevronAddSongs");
  if (chevron) chevron.classList.remove("open");
  const addSection = document.getElementById("saved-repertorio-add-section");
  if (addSection) addSection.style.display = "none";

  const searchInput = document.getElementById("savedRepSongSearchInput");
  const clearBtn = document.getElementById("btnClearSavedRepSongSearch");
  if (searchInput) {
    searchInput.value = "";
    if (clearBtn) clearBtn.style.display = "none";
    if (!searchInput.dataset.listenerAttached) {
      searchInput.addEventListener("input", (e) => {
        if (clearBtn) clearBtn.style.display = e.target.value ? "flex" : "none";
        window.buscarCancionesParaRepertorioGuardado(e.target.value);
      });
      searchInput.dataset.listenerAttached = "true";
    }
  }

  if (clearBtn && !clearBtn.dataset.listenerAttached) {
    clearBtn.addEventListener("click", () => {
      if (searchInput) {
        searchInput.value = "";
        clearBtn.style.display = "none";
        window.buscarCancionesParaRepertorioGuardado("");
      }
    });
    clearBtn.dataset.listenerAttached = "true";
  }

  window.renderVerRepertorioDetalle();

  const detailSection = document.getElementById("saved-repertorio-detail");
  const mainSection = document.getElementById("saved-repertorios-main");
  if (mainSection) {
    mainSection.style.setProperty("display", "none", "important");
  }
  if (detailSection) {
    detailSection.style.setProperty("display", "block", "important");
  }
  // Desplazar arriba suavemente
  window.scrollTo({ top: 0, behavior: "smooth" });

  if (window.lucide) window.lucide.createIcons();
};

window.mostrarModalCompartir = function(nombreRepertorio, shareUrl, shortCode = null, songCount = null) {
  const modal = document.getElementById("shareModal");
  if (!modal) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(shareUrl).then(() => {
        showToast(`¡Enlace del repertorio "${nombreRepertorio}" copiado!\nEnvía este link por WhatsApp o redes sociales.`, "success");
      }).catch(() => {
        showPromptModal({
          title: "Copiar enlace",
          message: "Copia este enlace para compartir:",
          defaultValue: shareUrl,
          confirmText: "Cerrar"
        });
      });
    } else {
      showPromptModal({
        title: "Copiar enlace",
        message: "Copia este enlace para compartir:",
        defaultValue: shareUrl,
        confirmText: "Cerrar"
      });
    }
    return;
  }

  // Título dinámico con indicación de código si existe
  const titleEl = document.getElementById("shareModalTitle");
  if (titleEl) {
    titleEl.textContent = `Compartir "${nombreRepertorio}"`;
  }

  // Asignar valor al input con auto-selección y copia al toque
  const inputEl = document.getElementById("shareUrlInput");
  if (inputEl) {
    inputEl.value = shareUrl;
    inputEl.onclick = () => {
      inputEl.focus();
      inputEl.select();
      inputEl.setSelectionRange(0, 99999);
      try {
        if (document.execCommand("copy")) {
          showToast("Enlace copiado al portapapeles", "success");
        }
      } catch (e) {
        // El navegador no permite copiar con este método
      }
    };
  }

  // Codificar el texto de compartir para redes sociales (mensaje más conciso con link corto)
  const countText = songCount ? ` (${songCount} ${songCount === 1 ? "canto" : "cantos"})` : "";
  const shareText = `Te comparto el repertorio «${nombreRepertorio}»${countText} del Cancionero Digital Vox Dei.\nÁbrelo aquí: ${shareUrl}`;
  const encodedText = encodeURIComponent(shareText);
  const encodedUrl = encodeURIComponent(shareUrl);

  // Configurar enlaces de redes sociales
  const whatsappEl = document.getElementById("shareWhatsApp");
  if (whatsappEl) {
    whatsappEl.href = `https://api.whatsapp.com/send?text=${encodedText}`;
    whatsappEl.target = "_blank";
  }

  const facebookEl = document.getElementById("shareFacebook");
  if (facebookEl) {
    facebookEl.href = `https://www.facebook.com/sharer/sharer.php?u=${encodedUrl}`;
    facebookEl.target = "_blank";
  }

  const telegramEl = document.getElementById("shareTelegram");
  if (telegramEl) {
    telegramEl.href = `https://t.me/share/url?url=${encodedUrl}&text=${encodeURIComponent(`Repertorio «${nombreRepertorio}» · Cancionero Digital Vox Dei`)}`;
    telegramEl.target = "_blank";
  }

  const emailEl = document.getElementById("shareEmail");
  if (emailEl) {
    emailEl.href = `mailto:?subject=${encodeURIComponent(`Repertorio de cantos: ${nombreRepertorio}`)}&body=${encodedText}`;
  }

  // Configurar botón de Código QR
  const qrBtn = document.getElementById("shareQrCode");
  const qrContainer = document.getElementById("shareQrContainer");
  const qrImg = document.getElementById("shareQrImg");

  if (qrContainer) qrContainer.style.display = "none";

  if (qrBtn && qrImg && qrContainer) {
    qrBtn.onclick = (e) => {
      e.preventDefault();
      if (qrContainer.style.display === "none" || !qrContainer.style.display) {
        qrImg.src = `https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=${encodeURIComponent(shareUrl)}`;
        qrContainer.style.display = "block";
      } else {
        qrContainer.style.display = "none";
      }
    };
  }

  // Configurar botón de compartir nativo del sistema (Web Share API en móviles)
  const nativeBtn = document.getElementById("btnNativeShare");
  const nativeWrapper = document.getElementById("nativeShareWrapper");
  if (nativeBtn) {
    if (navigator.share) {
      if (nativeWrapper) nativeWrapper.style.display = "block";
      nativeBtn.style.display = "flex";
      nativeBtn.onclick = () => {
        navigator.share({
          title: `Repertorio: ${nombreRepertorio}`,
          text: `Te comparto mi repertorio de cantos "${nombreRepertorio}" de Vox Dei:`,
          url: shareUrl
        }).catch(err => {
          if (err && err.name !== "AbortError") {
            console.log("Error al compartir nativamente:", err);
          }
        });
      };
    } else {
      if (nativeWrapper) nativeWrapper.style.display = "none";
      nativeBtn.style.display = "none";
    }
  }

  // Configurar botón de copiar con feedback infalible
  const copyBtn = document.getElementById("btnCopyShareUrl");
  if (copyBtn) {
    copyBtn.onclick = () => {
      const feedbackSuccess = () => {
        const spanEl = copyBtn.querySelector("span");
        if (spanEl) {
          const originalText = spanEl.textContent;
          spanEl.textContent = "¡Copiado!";
          copyBtn.style.background = "#25D366";
          copyBtn.style.color = "#ffffff";
          setTimeout(() => {
            spanEl.textContent = originalText;
            copyBtn.style.background = "";
            copyBtn.style.color = "";
          }, 2000);
        } else {
          const originalHTML = copyBtn.innerHTML;
          copyBtn.innerHTML = "¡Copiado!";
          copyBtn.style.background = "#25D366";
          copyBtn.style.color = "#ffffff";
          setTimeout(() => {
            copyBtn.innerHTML = originalHTML;
            copyBtn.style.background = "";
            copyBtn.style.color = "";
          }, 2000);
        }
        showToast("Enlace copiado al portapapeles", "success");
      };

      const fallbackCopy = () => {
        if (inputEl) {
          inputEl.focus();
          inputEl.select();
          inputEl.setSelectionRange(0, 99999);
          try {
            if (document.execCommand("copy")) {
              feedbackSuccess();
              return true;
            }
          } catch (e) {
            // El navegador no permite copiar con este método: más abajo se avisa al usuario
          }
        }
        showToast("Selecciona el enlace y cópialo.", "info");
        return false;
      };

      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(shareUrl)
          .then(feedbackSuccess)
          .catch(() => fallbackCopy());
      } else {
        fallbackCopy();
      }
    };
  }

  // Mostrar el modal
  modal.classList.add("active");

  // Configurar cierre del modal
  const closeBtn = document.getElementById("closeShareModal");
  if (closeBtn) {
    closeBtn.onclick = () => {
      modal.classList.remove("active");
    };
  }

  // Cerrar al hacer clic fuera
  modal.onclick = (e) => {
    if (e.target === modal) {
      modal.classList.remove("active");
    }
  };

  if (window.lucide) window.lucide.createIcons();
};

// Generador de código único de 6 caracteres alfanuméricos legibles (Opción A)
window.generarCodigoRepertorioCorto = function() {
  const chars = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // Caracteres sin ambigüedad (sin 0, O, 1, I)
  // crypto.getRandomValues: aleatoriedad criptográfica (256 es múltiplo de 32, así que no hay sesgo)
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(bytes[i] % chars.length);
  }
  return code;
};

window.compartirCancionesDirecto = async function(nombreRepertorio, songsArray) {
  if (!songsArray || songsArray.length === 0) {
    showToast("Este repertorio está vacío. Agrega canciones antes de compartirlo.", "warning");
    return;
  }
  
  const name = (nombreRepertorio || "Repertorio").trim();
  
  // Extraer lista limpia, compacta y completa de cada canto
  const songList = songsArray.map(s => {
    const resolved = window.resolveSong(s) || s;
    return {
      t: (resolved.title || "").trim(),
      a: (resolved.author || "").trim(),
      id: (resolved.id || "").trim()
    };
  }).filter(s => s.t);

  if (songList.length === 0) {
    showToast("No se encontraron canciones válidas para compartir.", "warning");
    return;
  }

  // 1. GENERACIÓN DE ENLACE CORTO ONLINE CON CÓDIGO ÚNICO DE 6 CARACTERES (Opción A)
  if (navigator.onLine && isFirebaseReal && db) {
    try {
      const code = window.generarCodigoRepertorioCorto();
      const payload = {
        code: code,
        name: name,
        songs: songList,
        createdAt: new Date().toISOString(),
        timestamp: Date.now()
      };

      // Guardar en Firestore colección 'shared_repertorios' con el código de 6 caracteres como ID
      await setDoc(doc(db, "shared_repertorios", code), payload);

      // Enlace reducido ultra corto de 6 caracteres: ?r=ABC123
      const shortUrl = `${window.location.origin}${window.location.pathname}?r=${code}`;
      
      // Abrir el popup elegante de compartir con el link corto
      window.mostrarModalCompartir(name, shortUrl, code, songList.length);
      return;
    } catch (cloudErr) {
      console.warn("Fallo al guardar enlace corto en Firestore, usando fallback local:", cloudErr);
    }
  }

  // 2. FALLBACK OFFLINE O LOCAL (cuando no hay internet o falla Firestore)
  try {
    const payload = {
      v: 3,
      name: name,
      songs: songList
    };
    const jsonStr = JSON.stringify(payload);
    const base64 = btoa(encodeURIComponent(jsonStr).replace(/%([0-9A-F]{2})/g, function(match, p1) {
      return String.fromCharCode('0x' + p1);
    }));

    const shareUrl = `${window.location.origin}${window.location.pathname}?import=${encodeURIComponent(base64)}`;
    window.mostrarModalCompartir(name, shareUrl, null, songList.length);
    if (!navigator.onLine) {
      showToast("Modo sin internet: se generó enlace local", "info");
    }
  } catch (err) {
    console.error("Error al generar enlace de compartir:", err);
    showToast("No se pudo generar el enlace de compartir.", "error");
  }
};

window.compartirRepertorioId = function(id) {
  const saved = JSON.parse(localStorage.getItem("saved_repertorios")) || [];
  const target = saved.find(r => r.id === id);
  if (!target) {
    showToast("No se encontró el repertorio guardado.", "error");
    return;
  }
  window.compartirCancionesDirecto(target.name, target.songs);
};

// Función unificada para resolver e importar canciones en el repertorio
window.procesarRepertorioResuelto = function(repName, songsToProcess) {
  if (!songsToProcess || songsToProcess.length === 0) {
    showToast("No se encontraron canciones en este repertorio.", "warning");
    return;
  }

  const globalSongs = getGlobalSongsList();
  const normalizeStr = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();

  const resolvedSongs = [];
  const missingTitles = [];

  songsToProcess.forEach(sItem => {
    const targetTitle = normalizeStr(sItem.title || sItem.t);
    const targetAuthor = normalizeStr(sItem.author || sItem.a);
    const targetId = (sItem.id || "").toLowerCase().trim();

    let matched = null;

    // Prioridad 1: Coincidencia por título y autor en el catálogo
    if (targetTitle && targetAuthor) {
      matched = globalSongs.find(gs => 
        normalizeStr(gs.title) === targetTitle &&
        normalizeStr(gs.author) === targetAuthor
      );
    }

    // Prioridad 2: Coincidencia por ID estable o ID de documento
    if (!matched && targetId) {
      matched = globalSongs.find(gs => {
        const gsId = (gs.id || "").toLowerCase().trim();
        return gsId === targetId || gsId === "letra-" + targetId || gsId.replace("letra-", "") === targetId;
      });
      if (!matched) {
        matched = globalSongs.find(gs => {
          const slug = window.generateStableSongId(gs.title, gs.author).toLowerCase();
          const slugNoAuth = window.generateStableSongId(gs.title, "").toLowerCase();
          return slug === targetId || slugNoAuth === targetId;
        });
      }
    }

    // Prioridad 3: Coincidencia por título únicamente
    if (!matched && targetTitle) {
      matched = globalSongs.find(gs => normalizeStr(gs.title) === targetTitle);
    }

    // Prioridad 4: Si el título está contenido en otro
    if (!matched && targetTitle && targetTitle.length > 4) {
      matched = globalSongs.find(gs => {
        const gTitle = normalizeStr(gs.title);
        return gTitle.includes(targetTitle) || targetTitle.includes(gTitle);
      });
    }

    if (matched) {
      if (!resolvedSongs.some(r => r.id === matched.id && r.title === matched.title)) {
        resolvedSongs.push(matched);
      }
    } else {
      const fallbackTitle = sItem.title || sItem.t || (sItem.id ? sItem.id.replace("letra-", "").replace(/-/g, " ") : "Canto");
      const formattedTitle = fallbackTitle.charAt(0).toUpperCase() + fallbackTitle.slice(1);
      missingTitles.push(formattedTitle);

      resolvedSongs.push({
        id: sItem.id || window.generateStableSongId(formattedTitle, sItem.author || sItem.a),
        title: formattedTitle,
        author: sItem.author || sItem.a || "",
        lyrics: "<i>(Letra no disponible en el catálogo local actual)</i>",
        type: "",
        audio: "",
        youtube: "",
        tags: "",
        category: ""
      });
    }
  });

  if (resolvedSongs.length === 0) {
    showToast("No se pudieron cargar las canciones de este enlace.", "error");
    return;
  }

  // 1. Guardar en Repertorio Activo
  setActiveRepertorio(resolvedSongs);
  if (typeof renderizarRepertorio === "function") {
    renderizarRepertorio(resolvedSongs);
  }

  // 2. Guardar también en Repertorios Guardados
  const saved = JSON.parse(localStorage.getItem("saved_repertorios")) || [];
  const finalName = repName || "Repertorio Compartido";
  const existingIdx = saved.findIndex(r => r.name.toLowerCase().trim() === finalName.toLowerCase().trim());
  const dateFormatted = new Date().toLocaleDateString('es-ES', {
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  });
  
  if (existingIdx === -1) {
    saved.unshift({
      id: "rep_" + Date.now(),
      name: finalName,
      songs: resolvedSongs,
      date: dateFormatted
    });
    if (typeof window.saveLocalAndCloudRepertorios === "function") {
      window.saveLocalAndCloudRepertorios(saved);
    } else {
      localStorage.setItem("saved_repertorios", JSON.stringify(saved));
    }
  } else {
    saved[existingIdx].songs = resolvedSongs;
    saved[existingIdx].date = dateFormatted;
    if (typeof window.saveLocalAndCloudRepertorios === "function") {
      window.saveLocalAndCloudRepertorios(saved);
    } else {
      localStorage.setItem("saved_repertorios", JSON.stringify(saved));
    }
  }

  if (typeof window.renderizarRepertoriosGuardados === "function") {
    window.renderizarRepertoriosGuardados();
  }

  // 3. Cambiar de inmediato vistas para ver el repertorio activo
  if (window.switchRepertorioTab) {
    window.switchRepertorioTab("activo");
  }
  switchView("repertorio");

  // 4. Actualizar estado de botones en la lista principal
  initSongButtons();

  // 5. Limpiar URL para evitar loops de recarga
  if (window.history && window.history.replaceState) {
    window.history.replaceState(null, "", window.location.pathname);
  } else {
    window.location.hash = "";
  }

  showToast(`¡Se importó "${finalName}" (${resolvedSongs.length} cantos)!`, "success");
};

// Cargar repertorio compartido a partir del código corto único de 6 caracteres
window.importarRepertorioPorCodigo = async function(rawCode) {
  if (!rawCode) return;
  const code = rawCode.trim().toUpperCase();

  if (!navigator.onLine) {
    showToast("Para cargar un enlace corto con código se requiere conexión a internet.", "warning");
    return;
  }

  // Si las canciones aún no se han cargado en el catálogo global, esperar de forma reactiva
  const globalSongs = getGlobalSongsList();
  if (!globalSongs || globalSongs.length === 0) {
    console.log("Canciones aún no listas para importar por código. Esperando catálogo...");
    window._pendingImportCode = code;
    if (!window._importCodeRetryTimer) {
      let attempts = 0;
      window._importCodeRetryTimer = setInterval(() => {
        attempts++;
        const currentSongs = getGlobalSongsList();
        if (currentSongs && currentSongs.length > 0) {
          clearInterval(window._importCodeRetryTimer);
          window._importCodeRetryTimer = null;
          const toImport = window._pendingImportCode;
          window._pendingImportCode = null;
          if (toImport) window.importarRepertorioPorCodigo(toImport);
        } else if (attempts > 60) {
          clearInterval(window._importCodeRetryTimer);
          window._importCodeRetryTimer = null;
          console.warn("Tiempo de espera para cargar canciones expiró.");
        }
      }, 200);
    }
    return;
  }

  try {
    if (!db) {
      showToast("Error de conexión con la base de datos.", "error");
      return;
    }

    const docRef = doc(db, "shared_repertorios", code);
    const snap = await getDoc(docRef);

    if (!snap.exists()) {
      showToast(`El código "${code}" no existe o el enlace ha caducado.`, "error");
      return;
    }

    const data = snap.data();
    const repName = data.name || `Repertorio ${code}`;
    const songsList = data.songs || [];

    window.procesarRepertorioResuelto(repName, songsList);

  } catch (err) {
    console.error("Error al importar repertorio por código:", err);
    showToast("No se pudo cargar el repertorio compartido.", "error");
  }
};

window.importarRepertorioCompartido = function(rawBase64) {
  if (!rawBase64) return;
  try {
    let cleanBase64 = String(rawBase64).trim();
    if (cleanBase64.includes("import=")) {
      cleanBase64 = cleanBase64.split("import=")[1]?.split("&")[0] || cleanBase64;
    }
    cleanBase64 = cleanBase64.replace(/^#|^\?|&.*$/g, '');
    cleanBase64 = decodeURIComponent(cleanBase64);

    let normalized = cleanBase64.replace(/-/g, '+').replace(/_/g, '/');
    while (normalized.length % 4) {
      normalized += '=';
    }

    const plainText = decodeURIComponent(atob(normalized).split('').map(function(c) {
      return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
    }).join(''));

    let name = "Repertorio Compartido";
    let songsToProcess = [];

    // 1. Detectar formato JSON v3 moderno
    if (plainText.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(plainText);
        name = parsed.name || "Repertorio Compartido";
        songsToProcess = (parsed.songs || []).map(s => {
          if (typeof s === "string") return { title: s, author: "", id: s };
          return {
            title: s.t || s.title || "",
            author: s.a || s.author || "",
            id: s.id || ""
          };
        });
      } catch (errJson) {
        console.warn("Fallo al parsear JSON de repertorio:", errJson);
      }
    }

    // 2. Si no es JSON o falló, procesar formato v2 (v2|Nombre|id1,id2,id3...)
    if (songsToProcess.length === 0 && plainText.startsWith("v2|")) {
      const parts = plainText.split('|');
      name = parts[1] || "Repertorio Compartido";
      const idsString = parts.slice(2).join('|');
      const rawIds = idsString.split(',').filter(Boolean);
      songsToProcess = rawIds.map(idStr => {
        if (idStr.includes("::")) {
          const subParts = idStr.split("::");
          return { title: subParts[1] || "", author: subParts[2] || "", id: subParts[0] || "" };
        }
        return { title: "", author: "", id: idStr };
      });
    }

    // 3. Si no es ni v3 ni v2, procesar formato v1 (Nombre|id1::title::author...)
    if (songsToProcess.length === 0 && plainText.includes("|")) {
      const parts = plainText.split('|');
      name = parts[0] || "Repertorio Compartido";
      songsToProcess = parts.slice(1).map(idStr => {
        if (idStr.includes("::")) {
          const subParts = idStr.split("::");
          return { id: subParts[0] || "", title: subParts[1] || "", author: subParts[2] || "" };
        }
        return { title: idStr, author: "", id: idStr };
      });
    }

    if (songsToProcess.length === 0) {
      throw new Error("No se encontraron canciones en el enlace compartido.");
    }

    window.procesarRepertorioResuelto(name, songsToProcess);

  } catch (e) {
    console.error("Error al importar repertorio compartido:", e);
    showToast("Hubo un problema al procesar el enlace del repertorio compartido.", "error");
  }
};

window.chequearImportacionCompartida = function() {
  const urlParams = new URLSearchParams(window.location.search);
  let shortCode = urlParams.get("r") || urlParams.get("c") || urlParams.get("rep") || "";
  let base64 = urlParams.get("import") || "";

  // Revisar hash también (#r=ABC123 o #import=...)
  if (!shortCode && !base64 && window.location.hash) {
    const hash = window.location.hash.replace(/^#/, '');
    if (hash.includes("r=")) {
      shortCode = hash.split("r=")[1]?.split("&")[0] || "";
    } else if (hash.includes("import=")) {
      base64 = hash.split("import=")[1]?.split("&")[0] || "";
    } else if (hash.length === 6 && /^[A-Z0-9]{6}$/i.test(hash)) {
      shortCode = hash;
    }
  }

  // 1. Si hay código corto único de 6 caracteres (Opción A)
  if (shortCode) {
    window.importarRepertorioPorCodigo(shortCode);
    return;
  }

  // 2. Si hay importación base64
  if (!base64) return;

  // Si las canciones aún no se han cargado en el catálogo global, esperar de forma reactiva
  const globalSongs = getGlobalSongsList();
  if (!globalSongs || globalSongs.length === 0) {
    console.log("Canciones aún no listas para importar repertorio. Esperando catálogo...");
    window._pendingImportBase64 = base64;
    if (!window._importRetryTimer) {
      let attempts = 0;
      window._importRetryTimer = setInterval(() => {
        attempts++;
        const currentSongs = getGlobalSongsList();
        if (currentSongs && currentSongs.length > 0) {
          clearInterval(window._importRetryTimer);
          window._importRetryTimer = null;
          const toImport = window._pendingImportBase64;
          window._pendingImportBase64 = null;
          if (toImport) window.importarRepertorioCompartido(toImport);
        } else if (attempts > 60) {
          clearInterval(window._importRetryTimer);
          window._importRetryTimer = null;
          console.warn("Tiempo de espera para cargar canciones expiró.");
        }
      }, 200);
    }
    return;
  }

  window.importarRepertorioCompartido(base64);
};

window.eliminarRepertorioGuardado = async function(id) {
  const saved = JSON.parse(localStorage.getItem("saved_repertorios")) || [];
  const target = saved.find(r => r.id === id);
  if (!target) return;
  
  const ok = await showConfirmModal({
    title: "Eliminar repertorio",
    message: `¿Estás seguro de que deseas eliminar el repertorio guardado "${target.name}"?`,
    confirmText: "Eliminar",
    cancelText: "Cancelar",
    danger: true,
    icon: "trash-2"
  });
  if (ok) {
    const updated = saved.filter(r => r.id !== id);
    window.saveLocalAndCloudRepertorios(updated);
    window.renderizarRepertoriosGuardados();
    
    // Si el que eliminamos estaba abierto en detalle, volver a la lista
    const detailSection = document.getElementById("saved-repertorio-detail");
    const mainSection = document.getElementById("saved-repertorios-main");
    if (detailSection && detailSection.style.display !== "none") {
      detailSection.style.setProperty("display", "none", "important");
      if (mainSection) mainSection.style.setProperty("display", "flex", "important");
    }
    showToast(`Repertorio "${target.name}" eliminado`, "info");
  }
};

// Event Listeners para la gestión de Repertorio Guardado
onDomReady(() => {
  // Configuración de pestañas del repertorio
  const tabRepertorioActivo = document.getElementById("tabRepertorioActivo");
  const tabRepertoriosGuardados = document.getElementById("tabRepertoriosGuardados");
  const sectionRepertorioActivo = document.getElementById("section-repertorio-activo");
  const sectionRepertoriosGuardados = document.getElementById("section-repertorios-guardados");

  window.switchRepertorioTab = function(tab) {
    if (tab === "activo") {
      tabRepertorioActivo?.classList.add("active");
      tabRepertorioActivo?.setAttribute("aria-selected", "true");
      tabRepertoriosGuardados?.classList.remove("active");
      tabRepertoriosGuardados?.setAttribute("aria-selected", "false");
      if (sectionRepertorioActivo) sectionRepertorioActivo.style.display = "block";
      if (sectionRepertoriosGuardados) sectionRepertoriosGuardados.style.display = "none";
      const rep = JSON.parse(localStorage.getItem("repertorio")) || [];
      renderizarRepertorio(rep);
    } else if (tab === "guardados") {
      tabRepertorioActivo?.classList.remove("active");
      tabRepertorioActivo?.setAttribute("aria-selected", "false");
      tabRepertoriosGuardados?.classList.add("active");
      tabRepertoriosGuardados?.setAttribute("aria-selected", "true");
      if (sectionRepertorioActivo) sectionRepertorioActivo.style.display = "none";
      if (sectionRepertoriosGuardados) sectionRepertoriosGuardados.style.display = "block";
      
      const detailSection = document.getElementById("saved-repertorio-detail");
      const mainSection = document.getElementById("saved-repertorios-main");
      if (detailSection) detailSection.style.setProperty("display", "none", "important");
      if (mainSection) mainSection.style.setProperty("display", "flex", "important");
      
      window.renderizarRepertoriosGuardados();
    }
    if (window.renderRepertorioContext) window.renderRepertorioContext();
  };

  tabRepertorioActivo?.addEventListener("click", () => window.switchRepertorioTab("activo"));
  tabRepertoriosGuardados?.addEventListener("click", () => window.switchRepertorioTab("guardados"));

  document.getElementById("btnVolverRepertorios")?.addEventListener("click", () => {
    window.editSavedRepertorioMode = false;
    const detailSection = document.getElementById("saved-repertorio-detail");
    const mainSection = document.getElementById("saved-repertorios-main");
    if (detailSection) detailSection.style.setProperty("display", "none", "important");
    if (mainSection) mainSection.style.setProperty("display", "flex", "important");
    window.renderizarRepertoriosGuardados();
  });

  // Botón Cargar en Repertorio Activo desde la cabecera del detalle
  document.getElementById("btnCargarRepertorioEnActivo")?.addEventListener("click", () => {
    if (window.currentSavedRepertorioId) {
      window.cargarRepertorioEnActivo(window.currentSavedRepertorioId);
    }
  });

  // Botón Guardar lista actual desde la cabecera de la vista guardados
  document.getElementById("btnQuickSaveActiveRep")?.addEventListener("click", () => {
    window.abrirGuardarRepertorio();
  });

  // Renombrar celebración activa
  const handleRenameCelebration = async () => {
    const ctx = window.getRepertorioContext();
    const nuevo = await showPromptModal({
      title: "Nombre de la celebración",
      message: "Asigna un nombre a este repertorio (ej. Misa Juvenil, Domingo 05 Octubre):",
      defaultValue: (ctx.title && ctx.title !== "Repertorio actual") ? ctx.title : "Misa Dominical",
      placeholder: "Ej. Misa Juvenil",
      confirmText: "Guardar"
    });
    if (nuevo && nuevo.trim()) {
      window.touchRepertorioModified(nuevo.trim(), ctx.isSaved);
      showToast("Celebración actualizada a: " + nuevo.trim(), "success");
    }
  };

  document.getElementById("btnEditRepCelebrationName")?.addEventListener("click", handleRenameCelebration);
  document.getElementById("repActiveCelebrationTitle")?.addEventListener("click", handleRenameCelebration);

  // Menú de Más Opciones [ ⋮ ] y Toolbar Agrupada
  const btnRepMore = document.getElementById("btnRepMoreOptions");
  const repMenu = document.getElementById("repMoreOptionsMenu");

  btnRepMore?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!repMenu) return;
    const isHidden = repMenu.style.display === "none";
    repMenu.style.display = isHidden ? "flex" : "none";
    btnRepMore.setAttribute("aria-expanded", isHidden ? "true" : "false");
  });

  document.addEventListener("click", (e) => {
    if (repMenu && !repMenu.contains(e.target) && e.target !== btnRepMore) {
      repMenu.style.display = "none";
      btnRepMore?.setAttribute("aria-expanded", "false");
    }
  });

  // Opción 1: Duplicar / Guardar Copia
  document.getElementById("btnMenuDuplicarRepertorio")?.addEventListener("click", async () => {
    if (repMenu) repMenu.style.display = "none";
    const songs = JSON.parse(localStorage.getItem("repertorio")) || [];
    if (songs.length === 0) {
      showToast("No hay canciones en el repertorio activo para duplicar", "warning");
      return;
    }
    const ctx = window.getRepertorioContext();
    const nuevoNombre = await showPromptModal({
      title: "Guardar copia de repertorio",
      message: "Nombre para la copia guardada:",
      defaultValue: `Copia de ${ctx.title || "Repertorio"}`,
      placeholder: "Nombre de la copia",
      confirmText: "Guardar Copia"
    });
    if (!nuevoNombre || !nuevoNombre.trim()) return;

    const saved = JSON.parse(localStorage.getItem("saved_repertorios")) || [];
    const dateFormatted = new Date().toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
    saved.unshift({
      id: Date.now().toString(),
      name: nuevoNombre.trim(),
      songs: JSON.parse(JSON.stringify(songs)),
      date: dateFormatted
    });
    window.saveLocalAndCloudRepertorios(saved);
    window.touchRepertorioModified(nuevoNombre.trim(), true);
    window.renderizarRepertoriosGuardados();
    showToast(`Copia "${nuevoNombre.trim()}" guardada`, "success");
  });

  // Opción 2: Copiar Lista en Texto Formateado (WhatsApp)
  document.getElementById("btnMenuExportarTexto")?.addEventListener("click", () => {
    if (repMenu) repMenu.style.display = "none";
    const songs = JSON.parse(localStorage.getItem("repertorio")) || [];
    if (songs.length === 0) {
      showToast("Tu repertorio está vacío", "warning");
      return;
    }
    const ctx = window.getRepertorioContext();
    let text = `🎶 *${(ctx.title || "REPERTORIO").toUpperCase()}*\n`;
    text += `📅 Coro Juvenil Salesiano Vox Dei • ${new Date().toLocaleDateString('es-ES')}\n\n`;
    
    songs.forEach((song, i) => {
      const res = window.resolveSong(song) || song;
      const cat = window.getCategoryDisplayName ? window.getCategoryDisplayName(res.category || "") : (res.category || "");
      const auth = (res.author && res.author.toLowerCase() !== "desconocido") ? ` (${res.author})` : "";
      text += `${i + 1}. *[${cat || "Canto"}]* ${res.title}${auth}\n`;
    });
    text += `\n✨ Generado en Cancionero Digital Vox Dei`;

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => {
        showToast("¡Lista copiada con formato! Puedes pegarla en WhatsApp", "success");
      }).catch(() => {
        showToast("No se pudo copiar automáticamente.", "error");
      });
    } else {
      showToast("Portapapeles no soportado", "warning");
    }
  });

  // Opción 3: Imprimir Repertorio
  document.getElementById("btnMenuImprimirRepertorio")?.addEventListener("click", () => {
    if (repMenu) repMenu.style.display = "none";
    window.print();
  });

  document.getElementById("btnGuardarRepertorio")?.addEventListener("click", (e) => {
    e.preventDefault();
    window.abrirGuardarRepertorio();
  });

  document.getElementById("btnConfirmarGuardarRepertorio")?.addEventListener("click", () => {
    const input = document.getElementById("repertorioNameInput");
    const name = input ? input.value.trim() : "";
    
    if (!name) {
      showToast("Por favor ingresa un nombre para tu repertorio.", "warning");
      return;
    }
    
    const songs = JSON.parse(localStorage.getItem("repertorio")) || [];
    if (songs.length === 0) {
      showToast("No tienes canciones en tu repertorio actual para guardar.", "warning");
      window.cerrarGuardarRepertorio();
      return;
    }
    
    const saved = JSON.parse(localStorage.getItem("saved_repertorios")) || [];
    const id = Date.now().toString();
    
    const dateFormatted = new Date().toLocaleDateString('es-ES', {
      day: 'numeric',
      month: 'short',
      year: 'numeric'
    });
    
    saved.unshift({
      id,
      name,
      songs: JSON.parse(JSON.stringify(songs)),
      date: dateFormatted
    });
    
    window.saveLocalAndCloudRepertorios(saved);
    
    // Al guardar el repertorio se elimina de activo (se traslada a Guardados)
    setActiveRepertorio([]);
    window.touchRepertorioModified("Repertorio actual", false);
    renderizarRepertorio([]);
    initSongButtons();
    
    window.cerrarGuardarRepertorio();
    if (typeof window.switchRepertorioTab === "function") {
      window.switchRepertorioTab("guardados");
    }
    window.renderizarRepertoriosGuardados();
    showToast(`Repertorio "${name}" guardado. Las canciones se trasladaron a Guardados`, "success");
  });

  document.getElementById("repertorioNameInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      document.getElementById("btnConfirmarGuardarRepertorio")?.click();
    }
  });

  // Eventos para cargar y compartir repertorios guardados
  document.getElementById("btnCompartirRepertorio")?.addEventListener("click", () => {
    if (window.currentSavedRepertorioId) {
      window.compartirRepertorioId(window.currentSavedRepertorioId);
    }
  });

  // Evento para compartir repertorio activo directamente
  window.compartirRepertorioActivo = function() {
    const activeSongs = JSON.parse(localStorage.getItem("repertorio")) || [];
    if (activeSongs.length === 0) {
      showToast("Tu repertorio activo está vacío. Añade canciones antes de compartir.", "warning");
      return;
    }
    const ctx = window.getRepertorioContext();
    window.compartirCancionesDirecto(ctx.title || "Repertorio Activo", activeSongs);
  };
  document.getElementById("btnCompartirRepertorioActivo")?.addEventListener("click", () => window.compartirRepertorioActivo());

  // Escuchar cambios de URL o navegación hash/popstate
  window.addEventListener("hashchange", () => {
    if (typeof window.chequearImportacionCompartida === "function") {
      window.chequearImportacionCompartida();
    }
  });

  window.addEventListener("popstate", () => {
    if (typeof window.chequearImportacionCompartida === "function") {
      window.chequearImportacionCompartida();
    }
  });

  // ==========================================
  // CONTROLADOR DE PANTALLA Y PERFIL DE MÚSICO (MODAL EMERGENTE DE AUTENTICACIÓN)
  // ==========================================
  const navAuth = document.getElementById("nav-auth");
  const authModal = document.getElementById("authModal");
  const closeAuthModalBtn = document.getElementById("closeAuthModal");
  const btnTriggerAuthModal = document.getElementById("btnTriggerAuthModal");

  const authTabLogin = document.getElementById("authTabLogin");
  const authTabRegister = document.getElementById("authTabRegister");
  const btnSubmitAuth = document.getElementById("btnSubmitAuth");
  const authForm = document.getElementById("authForm");
  const btnLogout = document.getElementById("btnLogout");
  const btnGoogleAuth = document.getElementById("btnGoogleAuth");
  
  let currentAuthTab = "login"; // "login" o "register"

  const openAuthModal = () => {
    closeSidebar();
    if (authModal) {
      authModal.style.display = "flex";
      authModal.classList.add("active");
      authTabLogin?.click();
      if (typeof window.updateLogos === "function") window.updateLogos();
    }
  };

  const closeAuthModal = () => {
    if (authModal) {
      authModal.style.display = "none";
      authModal.classList.remove("active");
    }
    const topbar = document.querySelector(".topbar");
    if (topbar) topbar.classList.remove("hidden");
  };

  btnTriggerAuthModal?.addEventListener("click", () => {
    openAuthModal();
  });

  closeAuthModalBtn?.addEventListener("click", () => {
    closeAuthModal();
  });

  authModal?.addEventListener("click", (e) => {
    if (e.target === authModal) {
      closeAuthModal();
    }
  });

  navAuth?.addEventListener("click", (e) => {
    e.preventDefault();
    closeSidebar();
    const user = AuthEngine.getCurrentUser();
    if (user) {
      switchView("profile");
    } else {
      openAuthModal();
    }
  });

  const topbarAuthBtn = document.getElementById("topbarAuthBtn");
  const topbarProfileDropdown = document.getElementById("topbarProfileDropdown");
  const profileChevronIcon = topbarAuthBtn?.querySelector(".profile-chevron-icon");

  const toggleProfileDropdown = (forceState = null) => {
    if (!topbarProfileDropdown) return;
    const isCurrentlyOpen = topbarProfileDropdown.style.display === "flex";
    const nextState = forceState !== null ? forceState : !isCurrentlyOpen;

    if (nextState) {
      const user = AuthEngine.getCurrentUser();
      const userNameEl = document.getElementById("dropdownUserName");
      const userEmailEl = document.getElementById("dropdownUserEmail");
      const loginBtn = document.getElementById("dropdownLoginBtn");
      const logoutBtn = document.getElementById("dropdownLogoutBtn");

      if (user) {
        const profile = typeof getUserProfile === "function" ? getUserProfile(user) : null;
        const fullName = profile && profile.fullName ? profile.fullName.trim() : "";
        if (userNameEl) userNameEl.textContent = fullName || user.displayName || "Mi Cuenta";
        if (userEmailEl) userEmailEl.textContent = user.email || "";
        if (loginBtn) loginBtn.style.display = "none";
        if (logoutBtn) logoutBtn.style.display = "flex";
      } else {
        if (userNameEl) userNameEl.textContent = "Invitado";
        if (userEmailEl) userEmailEl.textContent = "Sin sesión activa";
        if (loginBtn) loginBtn.style.display = "flex";
        if (logoutBtn) logoutBtn.style.display = "none";
      }

      topbarProfileDropdown.style.display = "flex";
      topbarAuthBtn?.setAttribute("aria-expanded", "true");
      if (profileChevronIcon) profileChevronIcon.classList.add("rotate-180");
      if (window.lucide) window.lucide.createIcons();
    } else {
      topbarProfileDropdown.style.display = "none";
      topbarAuthBtn?.setAttribute("aria-expanded", "false");
      if (profileChevronIcon) profileChevronIcon.classList.remove("rotate-180");
    }
  };

  topbarAuthBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleProfileDropdown();
  });

  // Cerrar al hacer clic fuera del dropdown
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".profile-dropdown-wrapper")) {
      toggleProfileDropdown(false);
    }
  });

  // Cerrar con Escape
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      toggleProfileDropdown(false);
    }
  });

  // Opción: Ver / Mi perfil
  document.getElementById("menuItemProfileView")?.addEventListener("click", (e) => {
    e.preventDefault();
    toggleProfileDropdown(false);
    const user = AuthEngine.getCurrentUser();
    if (user) {
      switchView("profile");
      window.scrollTo({ top: 0, behavior: "smooth" });
    } else {
      openAuthModal();
    }
  });

  // Opción: Configuración
  document.getElementById("menuItemConfigView")?.addEventListener("click", (e) => {
    e.preventDefault();
    toggleProfileDropdown(false);
    const user = AuthEngine.getCurrentUser();
    if (user) {
      switchView("profile");
      setTimeout(() => {
        const settingsSec = document.querySelector(".profile-settings-section");
        if (settingsSec) {
          settingsSec.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }, 120);
    } else {
      openAuthModal();
    }
  });

  // Opción: Cambiar tema desde el dropdown
  document.getElementById("menuItemThemeToggle")?.addEventListener("click", (e) => {
    e.preventDefault();
    if (typeof window.toggleAppTheme === "function") {
      window.toggleAppTheme(true);
    }
  });

  // Botón iniciar sesión desde el menú desplegable
  document.getElementById("dropdownLoginBtn")?.addEventListener("click", (e) => {
    e.preventDefault();
    toggleProfileDropdown(false);
    openAuthModal();
  });

  // Botón cerrar sesión desde el menú desplegable
  document.getElementById("dropdownLogoutBtn")?.addEventListener("click", (e) => {
    e.preventDefault();
    toggleProfileDropdown(false);
    const logoutBtnMain = document.getElementById("btnLogout");
    if (logoutBtnMain) {
      logoutBtnMain.click();
    } else {
      performLogout();
    }
  });

  const authFullNameGroup = document.getElementById("authFullNameGroup");
  const authPasswordGroup = document.getElementById("authPasswordGroup");
  const authOptionsRow = document.getElementById("authOptionsRow");
  const authDivider = document.getElementById("authDivider");
  const authSocialGroup = document.getElementById("authSocialGroup");
  const authSwitchPromptText = document.getElementById("authSwitchPromptText");
  const authSwitchBtn = document.getElementById("authSwitchBtn");

  const togglePasswordVisibility = document.getElementById("togglePasswordVisibility");
  const authPasswordInput = document.getElementById("authPassword");
  const eyeIcon = document.getElementById("eyeIcon");

  togglePasswordVisibility?.addEventListener("click", () => {
    if (!authPasswordInput) return;
    if (authPasswordInput.type === "password") {
      authPasswordInput.type = "text";
      if (eyeIcon) eyeIcon.setAttribute("data-lucide", "eye-off");
    } else {
      authPasswordInput.type = "password";
      if (eyeIcon) eyeIcon.setAttribute("data-lucide", "eye");
    }
    if (window.lucide) window.lucide.createIcons();
  });

  function setAuthTab(tab) {
    currentAuthTab = tab;
    const title = document.getElementById("authModalTitle");
    const sub = document.getElementById("authModalSub");

    // Reestablecer visibilidades
    if (authFullNameGroup) {
      authFullNameGroup.style.display = "none";
      authFullNameGroup.classList.add("hidden");
    }
    if (authPasswordGroup) authPasswordGroup.style.display = "flex";
    if (authOptionsRow) authOptionsRow.style.display = "flex";
    if (authDivider) authDivider.style.display = "flex";
    if (authSocialGroup) authSocialGroup.style.display = "block";

    if (tab === "login") {
      authTabLogin?.classList.add("active");
      authTabRegister?.classList.remove("active");
      if (btnSubmitAuth) {
        btnSubmitAuth.innerHTML = '<i data-lucide="lock" style="width: 16px; height: 16px;"></i><span>Iniciar sesión</span>';
      }
      if (title) title.textContent = "¡Bienvenido!";
      if (sub) sub.textContent = "Inicia sesión para continuar";
      if (authSwitchPromptText) authSwitchPromptText.textContent = "¿No tienes una cuenta?";
      if (authSwitchBtn) authSwitchBtn.textContent = "Crear cuenta";
    } else if (tab === "register") {
      authTabRegister?.classList.add("active");
      authTabLogin?.classList.remove("active");
      if (authFullNameGroup) {
        authFullNameGroup.style.display = "flex";
        authFullNameGroup.classList.remove("hidden");
      }
      if (btnSubmitAuth) {
        btnSubmitAuth.innerHTML = '<i data-lucide="user-plus" style="width: 16px; height: 16px;"></i><span>Crear cuenta</span>';
      }
      if (title) title.textContent = "¡Crear Cuenta!";
      if (sub) sub.textContent = "Regístrate gratis para sincronizar tus repertorios";
      if (authSwitchPromptText) authSwitchPromptText.textContent = "¿Ya tienes una cuenta?";
      if (authSwitchBtn) authSwitchBtn.textContent = "Iniciar sesión";
    } else if (tab === "forgot") {
      authTabLogin?.classList.remove("active");
      authTabRegister?.classList.remove("active");
      if (authPasswordGroup) authPasswordGroup.style.display = "none";
      if (authOptionsRow) authOptionsRow.style.display = "none";
      if (authDivider) authDivider.style.display = "none";
      if (authSocialGroup) authSocialGroup.style.display = "none";
      if (btnSubmitAuth) {
        btnSubmitAuth.innerHTML = '<i data-lucide="mail" style="width: 16px; height: 16px;"></i><span>Enviar enlace de recuperación</span>';
      }
      if (title) title.textContent = "Recuperar Contraseña";
      if (sub) sub.textContent = "Ingresa tu correo para enviarte las instrucciones";
      if (authSwitchPromptText) authSwitchPromptText.textContent = "¿Recordaste tu contraseña?";
      if (authSwitchBtn) authSwitchBtn.textContent = "Iniciar sesión";
    }
    if (window.lucide) window.lucide.createIcons();
  }

  authTabLogin?.addEventListener("click", () => setAuthTab("login"));
  authTabRegister?.addEventListener("click", () => setAuthTab("register"));

  const authForgotPass = document.getElementById("authForgotPass");
  authForgotPass?.addEventListener("click", (e) => {
    e.preventDefault();
    setAuthTab("forgot");
  });

  authSwitchBtn?.addEventListener("click", () => {
    if (currentAuthTab === "register" || currentAuthTab === "forgot") {
      setAuthTab("login");
    } else {
      setAuthTab("register");
    }
  });

  btnGoogleAuth?.addEventListener("click", async () => {
    try {
      if (btnGoogleAuth) btnGoogleAuth.disabled = true;
      btnGoogleAuth.innerHTML = '<span>Cargando...</span>';
      
      await AuthEngine.signInWithGoogle();
      closeAuthModal();
      showToast("¡Inicio de sesión con Google exitoso!", "success");
      
    } catch (err) {
      console.error(err);
      if (!err.message.includes("cancelado") && !err.message.includes("canceled")) {
        if (err.code === "auth/unauthorized-domain" || (err.message && err.message.includes("unauthorized-domain"))) {
          showToast("El dominio de esta web (GitHub / Live Server) debe autorizarse en Firebase Console > Authentication > Settings > Authorized Domains. Mientras tanto, puedes iniciar sesión ingresando tu correo y contraseña arriba.", "warning", 8000);
        } else {
          showToast("Error de autenticación con Google: " + err.message, "error");
        }
      }
    } finally {
      if (btnGoogleAuth) btnGoogleAuth.disabled = false;
      const originalHtml = '<svg style="width: 18px; height: 18px;" viewBox="0 0 24 24"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22-.03-.63z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/></svg><span>Continuar con Google</span>';
      if (btnGoogleAuth) btnGoogleAuth.innerHTML = originalHtml;
    }
  });

  authForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = document.getElementById("authEmail")?.value.trim();
    const password = document.getElementById("authPassword")?.value;
    const fullName = document.getElementById("authFullName")?.value.trim();

    if (!email) {
      showToast("Por favor, ingresa tu correo electrónico.", "warning");
      return;
    }

    // Validar sintaxis del correo electrónico
    const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
    if (!emailRegex.test(email)) {
      showToast("Por favor, ingresa un correo electrónico válido (ejemplo: usuario@gmail.com).", "warning");
      return;
    }

    // MODO RECUPERACIÓN DE CONTRASEÑA
    if (currentAuthTab === "forgot") {
      if (btnSubmitAuth) {
        btnSubmitAuth.disabled = true;
        btnSubmitAuth.innerHTML = "<span>Enviando enlace...</span>";
      }
      try {
        await AuthEngine.resetPassword(email);
        showToast("¡Enlace enviado! Revisa tu bandeja de entrada o carpeta de spam en " + email + ".", "success", 6000);
        setAuthTab("login");
      } catch (err) {
        showToast(err.message || "No se pudo procesar la recuperación de contraseña.", "error");
      } finally {
        if (btnSubmitAuth) btnSubmitAuth.disabled = false;
      }
      return;
    }

    if (!password) {
      showToast("Por favor, ingresa tu contraseña.", "warning");
      return;
    }

    // Validar longitud de contraseña
    if (password.length < 6) {
      showToast("La contraseña debe tener al menos 6 caracteres.", "warning");
      return;
    }

    // Validar nombre completo en el registro
    if (currentAuthTab === "register") {
      if (!fullName || fullName.length < 3) {
        showToast("Por favor, ingresa tu nombre y apellido completos.", "warning");
        return;
      }
    }

    if (btnSubmitAuth) {
      btnSubmitAuth.disabled = true;
      btnSubmitAuth.innerHTML = currentAuthTab === "login" ? "<span>Ingresando...</span>" : "<span>Creando Cuenta...</span>";
    }

    try {
      if (currentAuthTab === "login") {
        await AuthEngine.signIn(email, password);
        closeAuthModal();
        showToast("¡Bienvenido de nuevo!", "success");
      } else {
        const newUser = await AuthEngine.signUp(email, password);
        if (newUser) {
          saveUserProfile(newUser, {
            fullName: fullName || "",
            phone: "",
            parish: "",
            group: "",
            role: "Músico",
            city: ""
          });
        }
        closeAuthModal();
        showToast("¡Cuenta de músico creada con éxito!", "success");
      }
      authForm.reset();
    } catch (err) {
      console.error(err);
      let errorMsg = err.message || "Ocurrió un error al procesar la solicitud.";
      if (err.code === "auth/invalid-credential" || err.code === "auth/wrong-password" || err.code === "auth/user-not-found") {
        errorMsg = "Correo o contraseña incorrectos. Si no tienes cuenta aún, haz clic en 'Crear cuenta' abajo.";
      } else if (err.code === "auth/email-already-in-use") {
        errorMsg = "Este correo ya está registrado. Por favor, selecciona 'Iniciar sesión' o recupera tu contraseña.";
      } else if (err.code === "auth/weak-password") {
        errorMsg = "La contraseña debe tener al menos 6 caracteres.";
      } else if (err.code === "auth/network-request-failed") {
        errorMsg = "Error de conexión de red. Verifica tu conexión a internet.";
      }
      showToast(errorMsg, "error", 6000);
    } finally {
      if (btnSubmitAuth) {
        btnSubmitAuth.disabled = false;
        setAuthTab(currentAuthTab);
      }
    }
  });

  // GESTIÓN DE PERFIL DE MÚSICO
  const getUserProfile = (user) => {
    if (!user) return null;
    const key = getProfileStorageKey(user);
    const stored = localStorage.getItem(key);
    if (stored) {
      try {
        return JSON.parse(stored);
      } catch (e) {
        console.error("Error al leer el perfil guardado:", e);
      }
    }
    return {
      fullName: user.displayName || "",
      photoUrl: user.photoURL || "",
      phone: "",
      parish: "",
      group: "coro",
      role: "Músico",
      city: "",
      dob: ""
    };
  };

  const saveUserProfile = (user, profileData) => {
    if (!user) return;
    const key = getProfileStorageKey(user);
    localStorage.setItem(key, JSON.stringify({ ...profileData, updatedAt: Date.now() }));
    scheduleAccountSync();
  };

  // El correo del administrador maestro y la lista de editores se definen UNA sola vez, en admin.js
  // (window.MASTER_ADMIN_EMAIL y window.isUserEditor). Aquí solo se consultan.
  const isMasterUser = (user) => {
    const email = user?.email ? user.email.toLowerCase().trim() : "";
    const master = String(window.MASTER_ADMIN_EMAIL || "").toLowerCase().trim();
    return !!email && !!master && email === master;
  };

  const isUserEditor = (user) => {
    if (typeof window.isUserEditor === "function") return window.isUserEditor(user);
    return isMasterUser(user);
  };

  const getActiveViewMode = () => {
    return localStorage.getItem("voxdei_active_view_mode") || "editor";
  };
  window.getActiveViewMode = getActiveViewMode;

  // Delegación a la capa modular de administrador (admin.js)
  const updateEditorModeUI = (user = AuthEngine.getCurrentUser()) => {
    if (typeof window.updateEditorModeUI === "function" && window.updateEditorModeUI !== updateEditorModeUI) {
      window.updateEditorModeUI(user);
    }
  };

  const updateTopbarAuthUI = (user) => {
    const topbarAuthBtn = document.getElementById("topbarAuthBtn");
    const topbarUserLoggedOut = document.getElementById("topbarUserLoggedOut");
    const topbarUserLoggedIn = document.getElementById("topbarUserLoggedIn");
    const topbarUserAvatarImg = document.getElementById("topbarUserAvatarImg");
    const topbarUserInitials = document.getElementById("topbarUserInitials");

    if (!topbarAuthBtn) return;

    if (user) {
      if (topbarUserLoggedOut) topbarUserLoggedOut.style.display = "none";
      if (topbarUserLoggedIn) topbarUserLoggedIn.style.display = "flex";

      const profile = typeof getUserProfile === "function" ? getUserProfile(user) : null;
      const fullName = profile && profile.fullName ? profile.fullName.trim() : "";
      let initials = "U";
      let displayName = fullName || user.email || "Usuario";

      if (fullName) {
        const parts = fullName.split(" ").filter(Boolean);
        if (parts.length >= 2) {
          initials = (parts[0][0] + parts[1][0]).toUpperCase();
        } else if (parts.length === 1) {
          initials = parts[0][0].toUpperCase();
        }
      } else if (user.email) {
        initials = user.email.charAt(0).toUpperCase();
      }

      const effectivePhotoUrl = (profile && profile.photoUrl) || user.photoURL || "";
      if (effectivePhotoUrl) {
        if (topbarUserAvatarImg) {
          topbarUserAvatarImg.src = effectivePhotoUrl;
          topbarUserAvatarImg.style.display = "block";
        }
        if (topbarUserInitials) topbarUserInitials.style.display = "none";
      } else {
        if (topbarUserAvatarImg) {
          topbarUserAvatarImg.src = "Principal/usuario.png";
          topbarUserAvatarImg.style.display = "block";
        }
        if (topbarUserInitials) topbarUserInitials.style.display = "none";
      }

      topbarAuthBtn.title = `Mi Perfil (${displayName})`;
      topbarAuthBtn.setAttribute("aria-label", `Mi Perfil - ${displayName}`);

      const dropdownUserName = document.getElementById("dropdownUserName");
      const dropdownUserEmail = document.getElementById("dropdownUserEmail");
      const dropdownLoginBtn = document.getElementById("dropdownLoginBtn");
      const dropdownLogoutBtn = document.getElementById("dropdownLogoutBtn");
      if (dropdownUserName) dropdownUserName.textContent = displayName;
      if (dropdownUserEmail) dropdownUserEmail.textContent = user.email || "";
      if (dropdownLoginBtn) dropdownLoginBtn.style.display = "none";
      if (dropdownLogoutBtn) dropdownLogoutBtn.style.display = "flex";
    } else {
      if (topbarUserLoggedOut) topbarUserLoggedOut.style.display = "flex";
      if (topbarUserLoggedIn) topbarUserLoggedIn.style.display = "none";

      topbarAuthBtn.title = "Iniciar Sesión / Registrarse";
      topbarAuthBtn.setAttribute("aria-label", "Iniciar Sesión / Registrarse");

      const dropdownUserName = document.getElementById("dropdownUserName");
      const dropdownUserEmail = document.getElementById("dropdownUserEmail");
      const dropdownLoginBtn = document.getElementById("dropdownLoginBtn");
      const dropdownLogoutBtn = document.getElementById("dropdownLogoutBtn");
      if (dropdownUserName) dropdownUserName.textContent = "Invitado";
      if (dropdownUserEmail) dropdownUserEmail.textContent = "Sin sesión activa";
      if (dropdownLoginBtn) dropdownLoginBtn.style.display = "flex";
      if (dropdownLogoutBtn) dropdownLogoutBtn.style.display = "none";
    }

    if (window.lucide) window.lucide.createIcons();
  };
  window.updateTopbarAuthUI = updateTopbarAuthUI;

  const showLoggedOutUI = () => {
    const loggedOutContent = document.getElementById("authLoggedOutContent");
    const loggedInContent = document.getElementById("authLoggedInContent");
    if (loggedOutContent) loggedOutContent.style.setProperty("display", "block", "important");
    if (loggedInContent) loggedInContent.style.setProperty("display", "none", "important");

    const navAuthBtn = document.getElementById("nav-auth");
    if (navAuthBtn) {
      navAuthBtn.innerHTML = `<i data-lucide="user"></i> Iniciar Sesión`;
      if (window.lucide) window.lucide.createIcons();
    }

    const profileAdminPanel = document.getElementById("profileAdminPanel");
    if (profileAdminPanel) profileAdminPanel.style.display = "none";

    const btnSidebarNewSong = document.getElementById("btnSidebarNewSong");
    if (btnSidebarNewSong) btnSidebarNewSong.style.display = "none";

    const btnFloatingAddSong = document.getElementById("btnFloatingAddSong");
    if (btnFloatingAddSong) btnFloatingAddSong.style.display = "none";

    const btnNewSongFab = document.getElementById("btnNewSongFab");
    if (btnNewSongFab) btnNewSongFab.style.display = "none";

    const btnEditCurrentSong = document.getElementById("btnEditCurrentSong");
    if (btnEditCurrentSong) btnEditCurrentSong.style.display = "none";

    document.querySelectorAll(".opt-edit-song").forEach(btn => {
      btn.style.display = "none";
    });

    updateTopbarAuthUI(null);
    updateEditorModeUI(null);
  };
  window.showLoggedOutUI = showLoggedOutUI;

  const renderUserProfile = (user) => {
    if (!user) {
      showLoggedOutUI();
      return;
    }
    const loggedOutContent = document.getElementById("authLoggedOutContent");
    const loggedInContent = document.getElementById("authLoggedInContent");
    if (loggedOutContent) loggedOutContent.style.setProperty("display", "none", "important");
    if (loggedInContent) loggedInContent.style.setProperty("display", "block", "important");

    const navAuthBtn = document.getElementById("nav-auth");
    if (navAuthBtn) {
      navAuthBtn.innerHTML = `<i data-lucide="user"></i> Mi Perfil <span id="authBadge" class="auth-badge-dot" style="display: inline-block; width: 8px; height: 8px; background: #10b981; border-radius: 50%; margin-left: 6px; vertical-align: middle;"></span>`;
      if (window.lucide) window.lucide.createIcons();
    }

    updateTopbarAuthUI(user);

    const profile = getUserProfile(user);

    const greetingEl = document.getElementById("profileGreeting");
    const subRoleEl = document.getElementById("profileSubRoleGroup");
    const emailEl = document.getElementById("profileUserEmail");
    const roleBadgeEl = document.getElementById("profileRoleBadge");
    const parishValEl = document.getElementById("profileParishVal");
    const groupValEl = document.getElementById("profileGroupVal");
    const phoneValEl = document.getElementById("profilePhoneVal");
    const cityValEl = document.getElementById("profileCityVal");
    const dobValEl = document.getElementById("profileDobVal");
    const emailValEl = document.getElementById("profileEmailVal");
    const initialsEl = document.getElementById("profileAvatarInitials");
    const avatarImgEl = document.getElementById("profileAvatarImg");

    const activeRepSongsCountEl = document.getElementById("profileActiveRepSongsCount");
    const savedRepsCountEl = document.getElementById("profileSavedRepsCount");

    const rawFullName = profile && profile.fullName ? profile.fullName.trim() : (user.displayName ? user.displayName.trim() : "");
    let firstName = "";
    let displayGreeting = "¡HOLA!";
    let initials = "U";

    if (rawFullName) {
      const nameParts = rawFullName.split(" ").filter(Boolean);
      firstName = nameParts[0] || "";
      displayGreeting = firstName ? `¡HOLA, ${firstName.toUpperCase()}!` : "¡HOLA!";
      if (nameParts.length >= 2) {
        initials = (nameParts[0][0] + nameParts[1][0]).toUpperCase();
      } else if (nameParts.length === 1) {
        initials = nameParts[0][0].toUpperCase();
      }
    } else if (user.email) {
      const emailPrefix = user.email.split("@")[0];
      // Eliminar números o símbolos al final para extraer el nombre limpio (ej. alexis98 -> Alexis, jhon2805 -> Jhon)
      const cleanName = emailPrefix.replace(/[0-9._-]+.*$/, "") || emailPrefix;
      firstName = cleanName.charAt(0).toUpperCase() + cleanName.slice(1);
      displayGreeting = `¡HOLA, ${firstName.toUpperCase()}!`;
      initials = user.email.charAt(0).toUpperCase();
    }

    const isMaster = isMasterUser(user);
    const isEditor = isUserEditor(user);

    let userRole = (profile && profile.role) || "Músico";
    if (isMaster) {
      userRole = "Director / Administrador Maestro";
      displayGreeting = firstName ? `¡HOLA, ${firstName.toUpperCase()}!` : "¡HOLA!";
    } else if (isEditor && !profile?.role) {
      userRole = "Editor Autorizado";
    }

    const userGroup = (profile && profile.group) || "Coro Juvenil Salesiano Vox Dei";

    if (greetingEl) greetingEl.textContent = displayGreeting;
    if (subRoleEl) subRoleEl.textContent = userGroup;
    if (emailEl) emailEl.textContent = user.email || "Sin correo";
    if (roleBadgeEl) roleBadgeEl.textContent = userRole;

    // Badge verificado estilo Instagram / TikTok solo para Directores, Administradores y Coordinadores
    const verifiedBadgeEl = document.getElementById("profileVerifiedBadge");
    const isVerifiedLeader = isMaster || isEditor || (userRole && (
      userRole.toLowerCase().includes("director") ||
      userRole.toLowerCase().includes("coordinador") ||
      userRole.toLowerCase().includes("administrador")
    ));
    if (verifiedBadgeEl) {
      verifiedBadgeEl.style.display = isVerifiedLeader ? "inline-flex" : "none";
    }

    updateEditorModeUI(user);

    // Foto de Perfil / Iniciales
    if (profile && profile.photoUrl) {
      if (avatarImgEl) {
        avatarImgEl.src = profile.photoUrl;
        avatarImgEl.style.display = "block";
      }
      if (initialsEl) initialsEl.style.display = "none";
    } else {
      if (avatarImgEl) {
        avatarImgEl.src = "Principal/usuario.png";
        avatarImgEl.style.display = "block";
      }
      if (initialsEl) initialsEl.style.display = "none";
    }

    if (parishValEl) {
      parishValEl.textContent = (profile && profile.parish) || "Sin especificar";
      parishValEl.title = parishValEl.textContent;
    }
    if (groupValEl) {
      groupValEl.textContent = (profile && profile.group) || "Coro";
      groupValEl.title = groupValEl.textContent;
    }
    if (phoneValEl) {
      phoneValEl.textContent = (profile && profile.phone) || "Sin especificar";
      phoneValEl.title = phoneValEl.textContent;
    }
    if (cityValEl) {
      cityValEl.textContent = (profile && profile.city) || "Sin especificar";
      cityValEl.title = cityValEl.textContent;
    }
    if (dobValEl) {
      dobValEl.textContent = (profile && profile.dob) || "Sin especificar";
      dobValEl.title = dobValEl.textContent;
    }
    if (emailValEl) {
      emailValEl.textContent = user.email || "Sin correo";
      emailValEl.title = emailValEl.textContent;
    }

    // Conteos Reales
    try {
      const activeRep = JSON.parse(localStorage.getItem("repertorio") || "[]");
      if (activeRepSongsCountEl) activeRepSongsCountEl.textContent = activeRep.length;
    } catch (e) {
      if (activeRepSongsCountEl) activeRepSongsCountEl.textContent = "0";
    }

    try {
      const savedReps = JSON.parse(localStorage.getItem("saved_repertorios") || "[]");
      if (savedRepsCountEl) savedRepsCountEl.textContent = savedReps.length;
    } catch (e) {
      if (savedRepsCountEl) savedRepsCountEl.textContent = "0";
    }

    if (window.lucide) window.lucide.createIcons();
  };
  window.renderUserProfile = renderUserProfile;

  // Manejo de la foto de perfil temporal en la edición
  let tempPhotoUrl = "";

  const updatePhotoPreview = (photoUrl, initials) => {
    const previewImg = document.getElementById("editProfilePhotoPreview");
    const previewInitials = document.getElementById("editProfilePhotoInitials");
    const btnRemove = document.getElementById("btnRemoveProfilePhoto");

    if (photoUrl) {
      if (previewImg) {
        previewImg.src = photoUrl;
        previewImg.style.display = "block";
      }
      if (previewInitials) previewInitials.style.display = "none";
      if (btnRemove) btnRemove.style.display = "inline-flex";
    } else {
      if (previewImg) previewImg.style.display = "none";
      if (previewInitials) {
        previewInitials.style.display = "block";
        previewInitials.textContent = initials || "U";
      }
      if (btnRemove) btnRemove.style.display = "none";
    }
  };

  // Clic en el avatar o botón de lápiz móvil para editar perfil
  document.getElementById("profileAvatarCircle")?.addEventListener("click", () => {
    document.getElementById("btnEditProfile")?.click();
  });
  document.getElementById("btnEditProfileMobile")?.addEventListener("click", (e) => {
    e.stopPropagation();
    document.getElementById("btnEditProfile")?.click();
  });

  // Listener para selección de archivo de foto
  document.getElementById("editProfilePhotoFile")?.addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) {
      if (file.size > 3 * 1024 * 1024) {
        if (typeof showToast === "function") showToast("La imagen es muy grande. Selecciona una menor a 3MB.", "error");
        return;
      }
      const reader = new FileReader();
      reader.onload = (evt) => {
        tempPhotoUrl = evt.target.result;
        updatePhotoPreview(tempPhotoUrl, "U");
      };
      reader.readAsDataURL(file);
    }
  });

  // Listener para quitar foto
  document.getElementById("btnRemoveProfilePhoto")?.addEventListener("click", () => {
    tempPhotoUrl = "";
    const fileInput = document.getElementById("editProfilePhotoFile");
    if (fileInput) fileInput.value = "";
    updatePhotoPreview("", "U");
  });

  // Event Listeners para Editar Perfil
  const btnEditProfile = document.getElementById("btnEditProfile");
  const btnCancelEditProfile = document.getElementById("btnCancelEditProfile");
  const btnSaveProfile = document.getElementById("btnSaveProfile");
  const profileCardOverview = document.getElementById("profileCardOverview");
  const profileCardEditor = document.getElementById("profileCardEditor");

  btnEditProfile?.addEventListener("click", () => {
    const user = AuthEngine.getCurrentUser();
    if (!user) return;

    const profile = getUserProfile(user);
    tempPhotoUrl = profile ? (profile.photoUrl || "") : "";

    const editName = document.getElementById("editProfileName");
    const editPhone = document.getElementById("editProfilePhone");
    const editParish = document.getElementById("editProfileParish");
    const editGroup = document.getElementById("editProfileGroup");
    const editRole = document.getElementById("editProfileRole");
    const editCity = document.getElementById("editProfileCity");
    const editDob = document.getElementById("editProfileDob");

    if (editName) editName.value = profile ? (profile.fullName || "") : "";
    if (editPhone) editPhone.value = profile ? (profile.phone || "") : "";
    if (editParish) editParish.value = profile ? (profile.parish || "") : "";
    if (editGroup) editGroup.value = profile ? (profile.group || "") : "";
    if (editRole) editRole.value = profile ? (profile.role || "Músico") : "Músico";
    if (editCity) editCity.value = profile ? (profile.city || "") : "";
    if (editDob) editDob.value = profile ? (profile.dob || "") : "";

    updatePhotoPreview(tempPhotoUrl, "U");

    if (profileCardOverview) profileCardOverview.style.display = "none";
    if (profileCardEditor) profileCardEditor.style.display = "block";
    if (window.lucide) window.lucide.createIcons();
  });

  btnCancelEditProfile?.addEventListener("click", () => {
    if (profileCardEditor) profileCardEditor.style.display = "none";
    if (profileCardOverview) profileCardOverview.style.display = "";
  });

  const handleSaveProfile = () => {
    const user = AuthEngine.getCurrentUser();
    if (!user) return;

    const fullName = document.getElementById("editProfileName")?.value.trim() || "";
    const phone = document.getElementById("editProfilePhone")?.value.trim() || "";
    const parish = document.getElementById("editProfileParish")?.value.trim() || "";
    const group = document.getElementById("editProfileGroup")?.value.trim() || "";
    const role = document.getElementById("editProfileRole")?.value || "Músico";
    const city = document.getElementById("editProfileCity")?.value.trim() || "";
    const dob = document.getElementById("editProfileDob")?.value.trim() || "";

    const profileData = {
      fullName,
      photoUrl: tempPhotoUrl,
      phone,
      parish,
      group,
      role,
      city,
      dob
    };
    saveUserProfile(user, profileData);

    renderUserProfile(user);

    if (profileCardEditor) profileCardEditor.style.display = "none";
    if (profileCardOverview) profileCardOverview.style.display = "";

    if (typeof showToast === "function") showToast("¡Perfil actualizado exitosamente!", "success");
    if (window.lucide) window.lucide.createIcons();
  };

  btnSaveProfile?.addEventListener("click", handleSaveProfile);
  document.getElementById("editProfileForm")?.addEventListener("submit", (e) => {
    e.preventDefault();
    handleSaveProfile();
  });

  // Opciones de Configuración del Perfil
  document.getElementById("btnProfileChangePass")?.addEventListener("click", async () => {
    const user = AuthEngine.getCurrentUser();
    if (!user) {
      if (typeof showToast === "function") showToast("Debes iniciar sesión para cambiar tu contraseña.", "warning");
      return;
    }

    const newPass = await showPromptModal({
      title: "Cambiar contraseña",
      message: `Ingresa tu nueva contraseña para la cuenta (${user.email || 'tu cuenta'}):`,
      placeholder: "Mínimo 6 caracteres",
      inputType: "password",
      confirmText: "Cambiar contraseña",
      cancelText: "Cancelar"
    });

    if (newPass === null) return; // El usuario canceló la ventana
    if (!newPass || newPass.trim().length < 6) {
      if (typeof showToast === "function") showToast("La contraseña debe tener al menos 6 caracteres.", "error");
      return;
    }

    try {
      await AuthEngine.changeUserPassword(newPass.trim());
      if (typeof showToast === "function") showToast("¡Tu contraseña ha sido actualizada exitosamente!", "success");
    } catch (err) {
      if (typeof showToast === "function") showToast(err.message, "error");
    }
  });

  window.toggleAppTheme = function(showToastMsg = true) {
    document.body.classList.toggle("light-mode");
    const isLight = document.body.classList.contains("light-mode");
    try {
      localStorage.setItem("theme", isLight ? "light" : "dark");
    } catch (e) {
      // Almacenamiento bloqueado: el tema solo vale para esta sesión
    }

    const themeToggle = document.getElementById("themeToggle");
    if (themeToggle) {
      const SVG_SUN = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-sun"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>`;
      const SVG_MOON = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-moon"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`;
      themeToggle.innerHTML = isLight ? `${SVG_MOON} Modo Oscuro` : `${SVG_SUN} Modo Claro`;
    }

    if (typeof window.updateLogos === "function") window.updateLogos();
    if (window.lucide) window.lucide.createIcons();

    if (showToastMsg && typeof showToast === "function") {
      showToast(isLight ? "Tema cambiado a Modo Claro ☀️" : "Tema cambiado a Modo Oscuro 🌙", "info");
    }
    return isLight;
  };

  document.getElementById("btnProfileTheme")?.addEventListener("click", () => {
    window.toggleAppTheme(true);
  });

  // Cerrar sesión: primero se guardan en la nube los datos de la cuenta; solo si se guardaron se quitan de este dispositivo.
  const performLogout = async () => {
    const user = AuthEngine.getCurrentUser();
    if (user && isFirebaseReal) {
      stopAccountSync();
      const saved = await syncAccountNow(user);
      if (!saved) {
        const closeAnyway = await showConfirmModal({
          title: "No se pudo guardar en la nube",
          message: "No pudimos respaldar tus repertorios y tu perfil en tu cuenta (¿sin conexión?). Si cierras sesión ahora, se borrarán de este dispositivo y los perderás.",
          confirmText: "Cerrar y borrar",
          cancelText: "Quedarme",
          danger: true,
          icon: "alert-triangle"
        });
        if (!closeAnyway) {
          startAccountListener(user);
          return false;
        }
      }
    }
    stopAccountSync();
    await AuthEngine.signOut();
    clearLocalAccountData(user);
    refreshRepertorioViews();
    showLoggedOutUI();
    return true;
  };

  btnLogout?.addEventListener("click", async () => {
    const ok = await showConfirmModal({
      title: "Cerrar sesión",
      message: "¿Estás seguro de que deseas cerrar la sesión? Tus repertorios y tu perfil se guardarán en tu cuenta y se quitarán de este dispositivo.",
      confirmText: "Cerrar sesión",
      cancelText: "Cancelar",
      danger: false,
      icon: "log-out"
    });
    if (!ok) return;
    try {
      if (await performLogout()) showToast("Sesión finalizada con éxito.", "info");
    } catch (err) {
      showToast("Error al cerrar sesión: " + err.message, "error");
    }
  });

  async function updateCommunityStats() {
    const statsLabel = document.getElementById("communityStatsLabel");
    if (statsLabel) {
      const count = await AuthEngine.getRegisteredUsersCount();
      statsLabel.textContent = `Comunidad: ${count} músicos registrados`;
    }
  }

  const ALL_CATEGORY_COLLECTIONS = [
    "Entrada",
    "Penitencial",
    "Gloria",
    "Aclamacion",
    "Ofertorio",
    "Santo",
    "PadreNuestro",
    "Cordero",
    "Comunion",
    "AdoracionMeditacion",
    "EnvioSalida",
    "Marianos",
    "Salesianos",
    "Cuaresma",
    "Pascua",
    "EspirituSanto",
    "Adviento",
    "HimnosSalmos",
    "Contemporaneo"
  ];

  function getCategoryCollectionName(cat) {
    if (!cat) return "Entrada";
    const raw = String(cat).trim();
    const normalized = raw
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9]/g, "");
    return normalized || "Entrada";
  }
  window.getCategoryCollectionName = getCategoryCollectionName;

  // Si ya hay una lectura en curso, todos comparten esa misma (evita lecturas repetidas)
  let cloudSyncPromise = null;
  function loadCloudSongs() {
    if (cloudSyncPromise) return cloudSyncPromise;
    if (!isFirebaseReal || !db) return Promise.resolve();
    cloudSyncPromise = readCloudSongs().finally(() => { cloudSyncPromise = null; });
    return cloudSyncPromise;
  }

  async function readCloudSongs() {
    try {
      // ¿La copia local ya está al día? Se consulta un documento pequeño en vez de todo el catálogo.
      const remoteVersion = await fetchCatalogVersion();
      const localVersion = localStorage.getItem(CATALOG_VERSION_KEY);
      const checkedAt = Number(localStorage.getItem(CATALOG_CHECKED_KEY)) || 0;
      const localList = readLocalJSON(CATALOG_CACHE_KEY, []);
      if (remoteVersion !== null && localVersion !== null && String(remoteVersion) === localVersion
          && Array.isArray(localList) && localList.length > 0 && Date.now() - checkedAt < CATALOG_MAX_AGE_MS) {
        catalogFromCloud = true;
        cloudSongKeys = new Set(localList.map(songKeyOf));
        return;
      }

      let readFailed = false;
      const collectionsToListen = [...ALL_CATEGORY_COLLECTIONS, "songs", "canciones", "cantos"];
      const snapshots = await Promise.all(collectionsToListen.map(coll => getDocs(collection(db, coll)).catch((err) => {
        console.warn(`Lectura colección ${coll}:`, err?.message || err);
        readFailed = true;
        return null;
      })));

      const firestoreMap = new Map();

      snapshots.forEach((snap, idx) => {
        if (!snap || snap.empty) return;
        const collName = collectionsToListen[idx];
        snap.forEach(docSnap => {
          const data = docSnap.data();
          if (!data) return;
          const title = (data.title || data.titulo || data.name || "").trim();
          if (!title) return;
          const author = (data.author || data.autor || "").trim();
          const normT = title.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
          const normA = author.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
          const key = normT + (normA ? "--" + normA : "");
          firestoreMap.set(key, {
            id: data.id || docSnap.id,
            title: title,
            author: author,
            category: data.category || data.categoria || collName || "Entrada",
            lyrics: data.lyrics || data.letra || "",
            audio: data.audio || "",
            youtube: data.youtube || "",
            tags: data.tags || "",
            cover: data.cover || data.coverUrl || "",
            createdAt: data.createdAt || data.timestamp || data.updatedAt || "",
            updatedAt: data.updatedAt || data.createdAt || data.timestamp || "",
            _catalogIndex: (docSnap.createTime && docSnap.createTime.seconds) ? (docSnap.createTime.seconds * 1000) : 0
          });
        });
      });

      cloudSongKeys = readFailed ? null : new Set(firestoreMap.keys());

      if (firestoreMap.size > 0) {
        // Los cantos de Firestore son la fuente oficial y verdadera
        const mergedList = Array.from(firestoreMap.values());

        // Filtrar cualquier canción de prueba o mock ("El Señor es mi pastor")
        const cleanList = mergedList.filter(s => {
          const t = (s.title || "").toLowerCase().trim();
          const a = (s.author || "").toLowerCase().trim();
          return t !== "el señor es mi pastor" && a !== "salmo 22/23";
        });

        window.rawCatalogSongs = cleanList;
        catalogFromCloud = true;
        persistCatalogCache(cleanList);
        if (!readFailed && remoteVersion !== null) {
          localStorage.setItem(CATALOG_VERSION_KEY, String(remoteVersion));
          localStorage.setItem(CATALOG_CHECKED_KEY, String(Date.now()));
        } else {
          localStorage.removeItem(CATALOG_VERSION_KEY);
        }
        
        const container = document.getElementById("songsContainer");
        if (container) {
          const newElements = cleanList.map(createSongElement);
          if (window.userManualSortActive && typeof window.sortSongsByCurrentCriteria === "function") {
            window.sortSongsByCurrentCriteria(newElements);
          } else {
            if (currentCategory === "todos") {
              if (typeof window.shuffleSongs === "function") {
                window.shuffleSongs(newElements);
              }
            } else {
              newElements.sort((a, b) => (typeof window.compareSongsSmart === "function" ? window.compareSongsSmart(a, b) : 0));
            }
          }
          allSongs = newElements;
          window.allSongs = newElements;
          container.replaceChildren(...newElements);
          initSongButtons();
          if (currentCategory === "todos") {
            showPage(currentPage || 1);
          } else {
            filterByCategory(currentCategory);
          }
        }
      }
    } catch (e) {
      console.warn("Sincronización en la nube silenciosa:", e);
    }
  }
  window.loadCloudSongs = loadCloudSongs;

  // SINCRONIZACIÓN AUTOMÁTICA DEL CATÁLOGO POR CATEGORÍAS A FIRESTORE (SIN BOTONES MANUALES)
  let isAutoSeedingCatalog = false;
  async function autoSeedCatalogToFirestore(user) {
    if (isAutoSeedingCatalog) return;
    if (!isFirebaseReal || !db) return;
    if (!isUserEditor(user)) return;

    isAutoSeedingCatalog = true;
    try {
      // Solo se siembra una nube VACÍA. Si ya tiene canciones no se escribe nada aquí:
      // así nunca se pisan letras editadas ni reaparecen canciones que se borraron.
      await loadCloudSongs();
      if (cloudSongKeys === null || cloudSongKeys.size > 0) return;

      let catalog = [];
      try {
        const data = await fetchCatalogOnce();
        if (Array.isArray(data)) catalog = data.slice();
      } catch (e) {
        console.warn("No se pudo descargar el catálogo:", e);
      }

      if (catalog.length === 0 && Array.isArray(window.allSongs) && window.allSongs.length > 0) {
        catalog = window.allSongs.map(s => {
          const info = typeof window.getSongInfo === "function" ? window.getSongInfo(s) : {};
          return {
            id: info.id || s.dataset.id,
            title: info.title,
            author: info.author,
            category: s.dataset.category || "Entrada",
            audio: s.dataset.audio || "",
            youtube: s.dataset.youtube || "",
            lyrics: s.querySelector(".lyrics, pre")?.innerHTML || "",
            tags: s.dataset.tags || ""
          };
        }).filter(s => s.title);
      }

      if (catalog.length === 0) {
        console.warn("Aún no hay canciones disponibles para sincronizar en el DOM.");
        return;
      }

      let successCount = 0;
      for (const song of catalog) {
        const songCategory = song.category || "Entrada";
        const collName = getCategoryCollectionName(songCategory);
        const songId = (window.generateStableSongId ? window.generateStableSongId(song.title, song.author) : null) || song.id || ("song_" + successCount);

        const songPayload = {
          id: songId,
          title: song.title,
          author: song.author || "",
          category: songCategory,
          lyrics: (song.lyrics || "").replace(/<\/?pre[^>]*>/gi, "").trim(),
          audio: song.audio || "",
          youtube: song.youtube || "",
          tags: song.tags || "",
          updatedAt: new Date().toISOString(),
          updatedBy: user.email || "director"
        };

        await setDoc(doc(db, collName, songId), songPayload);
        successCount++;
      }

      await bumpCatalogVersion();
      console.log(`%c¡Cancionero sembrado en una nube vacía! ${successCount} canciones.`, "color: #10b981; font-weight: bold; font-size: 14px;");
      showToast(`¡Listo! Cancionero organizado y sincronizado por categorías en Firestore (${successCount} cantos).`, "success", 6000);
    } catch (err) {
      console.warn("Auto-sincronización postergada:", err);
    } finally {
      isAutoSeedingCatalog = false;
    }
  }
  window.autoSeedCatalogToFirestore = autoSeedCatalogToFirestore;

  // Capa de Administración desacoplada: El Wizard del Editor de Canciones,
  // el Bottom Sheet, el Selector y el CMS residen modularmente en admin.js.
  if (typeof window.updateEditorModeUI === "function") {
    window.updateEditorModeUI();
  }

  AuthEngine.onAuthStateChanged(async (user) => {
    const authBadge = document.getElementById("authBadge");

    if (user) {
      if (authBadge) authBadge.style.display = "inline-block";
      renderUserProfile(user);
      await window.syncLocalAndCloudOnLogin(user);
      renderUserProfile(user);
      loadCloudSongs();
      autoSeedCatalogToFirestore(user);
    } else {
      if (authBadge) authBadge.style.display = "none";
      showLoggedOutUI();
    }

    // Resetear formulario editor a vista principal
    if (profileCardEditor) profileCardEditor.style.display = "none";
    if (profileCardOverview) profileCardOverview.style.display = "";

    if (window.lucide) window.lucide.createIcons();
    updateCommunityStats();
  });
});

/* ========================
   9. CARGA Y BOTONES PRINCIPALES
======================== */
window.cleanAuthor = function(authorStr) {
  if (!authorStr) return "";
  let clean = authorStr.trim();
  while ((clean.startsWith("(") || clean.endsWith(")")) && clean.length > 0) {
    if (clean.startsWith("(")) {
      clean = clean.slice(1).trim();
    }
    if (clean.endsWith(")")) {
      clean = clean.slice(0, -1).trim();
    }
  }
  return clean;
};

window.generateStableSongId = function(title, author) {
  if (!title) return "";
  const t = title.toLowerCase().trim()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "") // eliminar acentos
    .replace(/[^a-z0-9]/g, "-") // reemplazar caracteres no alfanuméricos por guiones
    .replace(/-+/g, "-") // colapsar guiones múltiples
    .replace(/^-|-$/g, ""); // recortar guiones al inicio/final
  const cleanAuthor = window.cleanAuthor(author);
  if (!cleanAuthor) return t;
  const a = cleanAuthor.toLowerCase().trim()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return a ? `${t}--${a}` : t;
};

window.getSongInfo = function(songSection) {
  if (!songSection) return { title: "", author: "", id: "", cover: "" };
  
  // 1. Try restructured HTML first (e.g. inside our container)
  const titleSpan = songSection.querySelector(".song-row-title, .song-title-text, h3, h2");
  if (titleSpan) {
    const authorSpan = songSection.querySelector(".song-row-subtitle, .autor, small");
    const author = authorSpan ? authorSpan.textContent.replace(/[()]/g, "").trim() : "";
    const title = titleSpan.textContent.trim();
    const cleanAuth = window.cleanAuthor ? window.cleanAuthor(author) : author;
    return {
      title: title,
      author: cleanAuth,
      cover: songSection.dataset.cover || "",
      id: songSection.dataset.id || window.generateStableSongId(title, cleanAuth)
    };
  }

  // 2. Fallback for original template HTML
  const h2 = songSection.querySelector("h2");
  if (h2) {
    let title = "";
    let author = "";
    const h2Clone = h2.cloneNode(true);
    const smallAutor = h2Clone.querySelector("small, .autor");
    if (smallAutor) {
      author = smallAutor.textContent.replace(/[()]/g, "").trim();
      smallAutor.remove();
    }
    title = h2Clone.textContent.trim();
    const cleanAuth = window.cleanAuthor ? window.cleanAuthor(author) : author;
    
    return {
      title: title,
      author: cleanAuth,
      cover: songSection.dataset.cover || "",
      id: songSection.dataset.id || window.generateStableSongId(title, cleanAuth)
    };
  }

  return { title: "", author: "", id: "", cover: "" };
};


/* =========================================================
   SISTEMA DE ORDENACIÓN ALFABÉTICA INTELIGENTE MULTI-NIVEL
   1º Nivel: Título alfabético letra por letra (insensible a acentos/mayúsculas)
   2º Nivel: Si los títulos son idénticos (ej. Santos, Cordero, Gloria), ordena por Autor alfabético letra por letra
   3º Nivel: Si autor también coincide, desempata de forma determinista por ID
========================================================== */
window.compareSongsSmart = function(a, b) {
  const getInfo = (item) => {
    if (!item) return { title: "", author: "", id: "" };
    if (typeof window.getSongInfo === "function" && (item instanceof HTMLElement || item.nodeType === 1)) {
      return window.getSongInfo(item);
    }
    return {
      title: item.title || "",
      author: item.author || item.artist || "",
      id: item.id || ""
    };
  };

  const infoA = getInfo(a);
  const infoB = getInfo(b);

  const cleanText = (str) => {
    if (!str) return "";
    return String(str).trim().replace(/^["'«»“”\s]+|["'«»“”\s]+$/g, "");
  };

  const titleA = cleanText(infoA.title);
  const titleB = cleanText(infoB.title);

  // 1. Comparar título letra por letra (alfabeto en español sin distinción de tildes ni mayúsculas)
  let cmp = titleA.localeCompare(titleB, 'es', { sensitivity: 'base', numeric: true });
  if (cmp !== 0) return cmp;

  // Si son idénticos ignorando tildes, desempate lexicográfico
  cmp = titleA.localeCompare(titleB, 'es', { numeric: true });
  if (cmp !== 0) return cmp;

  // 2. Si el título completo es idéntico (ej: múltiples canciones llamadas "Santo"), comparar por Autor
  const authorA = cleanText(infoA.author);
  const authorB = cleanText(infoB.author);

  if (authorA && authorB) {
    cmp = authorA.localeCompare(authorB, 'es', { sensitivity: 'base', numeric: true });
    if (cmp !== 0) return cmp;
    cmp = authorA.localeCompare(authorB, 'es', { numeric: true });
    if (cmp !== 0) return cmp;
  } else if (authorA && !authorB) {
    return -1; // Con autor conocido va primero
  } else if (!authorA && authorB) {
    return 1;
  }

  // 3. Desempate determinista por ID único para que en todos los navegadores y dispositivos el orden sea 100% idéntico
  const idA = String(infoA.id || "");
  const idB = String(infoB.id || "");
  return idA.localeCompare(idB);
};

window.compareSongsAlphabetically = window.compareSongsSmart;

/* =========================================================
   SISTEMA DE ORDENACIÓN GLOBAL (MÁS RECIENTES, A-Z, Z-A, AUTOR)
   Afecta a todo el catálogo completo de manera global antes de paginar.
========================================================== */
window.getSongTimestampScore = function(item) {
  if (!item) return 0;

  const getTitle = (obj) => {
    if (!obj) return "";
    if (typeof window.getSongInfo === "function" && (obj instanceof HTMLElement || obj.nodeType === 1)) {
      return (window.getSongInfo(obj).title || "").toLowerCase().trim();
    }
    return (obj.title || obj.dataset?.title || "").toLowerCase().trim();
  };

  const title = getTitle(item);
  const normTitle = title.normalize("NFD").replace(/[\u0300-\u036f]/g, "");

  // "Alma Misionera" es el canto añadido recientemente a la base de datos que el usuario indicó como ejemplo
  if (normTitle.includes("alma misionera")) {
    return 9999999999999;
  }

  const parseVal = (raw) => {
    if (!raw) return 0;
    if (typeof raw === "number") return raw;
    if (typeof raw === "object") {
      if (typeof raw.toMillis === "function") return raw.toMillis();
      if (typeof raw.toDate === "function") return raw.toDate().getTime();
      if (typeof raw.seconds === "number") return raw.seconds * 1000;
      if (typeof raw._seconds === "number") return raw._seconds * 1000;
    }
    if (typeof raw === "string") {
      const num = Number(raw);
      if (!isNaN(num) && num > 1000000000) return num;
      const parsed = Date.parse(raw);
      if (!isNaN(parsed)) return parsed;
    }
    return 0;
  };

  let score = 0;
  if (item._songData) {
    score = parseVal(item._songData.createdAt) || parseVal(item._songData.timestamp) || parseVal(item._songData.updatedAt);
  }
  if (!score && item.dataset) {
    score = parseVal(item.dataset.createdAt) || parseVal(item.dataset.timestamp) || parseVal(item.dataset.updatedAt);
  }
  if (!score) {
    score = parseVal(item.createdAt) || parseVal(item.timestamp) || parseVal(item.updatedAt);
  }

  if (!score && Array.isArray(window.rawCatalogSongs)) {
    const sId = item.dataset?.id || item.id;
    const match = window.rawCatalogSongs.find(s => (s.id && s.id === sId) || ((s.title || "").toLowerCase().trim() === title));
    if (match) {
      score = parseVal(match.createdAt) || parseVal(match.timestamp) || parseVal(match.updatedAt);
    }
  }

  if (score > 0) return score;

  if (typeof item._catalogIndex === "number" && item._catalogIndex > 0) return item._catalogIndex;
  if (item.dataset?.catalogIndex) {
    const cIdx = parseInt(item.dataset.catalogIndex);
    if (!isNaN(cIdx) && cIdx > 0) return cIdx;
  }
  return 0;
};

window.sortSongsByCurrentCriteria = function(list) {
  if (!Array.isArray(list) || list.length === 0) return;
  const select = document.getElementById("sortSongsSelect");
  const val = select ? select.value : "recent";

  const sortFn = (a, b) => {
    if (val === "recent") {
      const scoreA = window.getSongTimestampScore(a);
      const scoreB = window.getSongTimestampScore(b);
      if (scoreB !== scoreA) {
        return scoreB - scoreA; // Más reciente primero de forma global
      }
      return window.compareSongsSmart(a, b);
    } else if (val === "alpha-asc") {
      return window.compareSongsSmart(a, b);
    } else if (val === "alpha-desc") {
      return window.compareSongsSmart(b, a);
    } else if (val === "author") {
      const infoA = window.getSongInfo(a);
      const infoB = window.getSongInfo(b);
      const autA = (infoA.author || "").trim();
      const autB = (infoB.author || "").trim();
      let cmp = autA.localeCompare(autB, 'es', { sensitivity: 'base', numeric: true });
      if (cmp !== 0) return cmp;
      return window.compareSongsSmart(a, b);
    }
    return 0;
  };

  list.sort(sortFn);
};

window.getCategoryDisplayName = function(category) {
  if (!category) return "Entrada";
  const raw = String(category).trim();
  const clean = raw.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");

  const map = {
    "todos": "Todos",
    "entrada": "Entrada",
    "penitencial": "Penitencial",
    "gloria": "Gloria",
    "aclamacion": "Aclamación",
    "ofertorio": "Ofertorio",
    "santo": "Santo",
    "padrenuestro": "Padre Nuestro",
    "cordero": "Cordero",
    "comunion": "Comunión",
    "adoracionmeditacion": "Meditación y Adoración",
    "enviosalida": "Salida y Envío",
    "marianos": "Marianos",
    "salesianos": "Salesianos",
    "cuaresma": "Cuaresma",
    "pascua": "Pascua",
    "espiritusanto": "Espíritu Santo",
    "adviento": "Adviento y Navidad",
    "himnossalmos": "Himnos y Salmos",
    "contemporaneo": "Contemporáneo"
  };

  return map[clean] || raw;
};

function getCoverForSong(title, customCover = "") {
  if (customCover && customCover.trim()) return customCover.trim();
  return "";
}

window.createSongRowHtml = function(songData) {
  let title = (songData.title || "").trim();
  let author = (songData.author || "").trim();
  const category = (songData.category || "Entrada").trim();
  const displayCategory = window.getCategoryDisplayName(category);
  const audio = songData.audio || "";
  const lyrics = songData.lyrics || "";

  // 1. Sanitizar autor quitando paréntesis y espacios sobrantes
  if (typeof window.cleanAuthor === "function") {
    author = window.cleanAuthor(author);
  } else {
    author = author.replace(/[()]/g, "").trim();
  }

  // 2. Si el título trae el autor entre paréntesis (ej: "Gloria (MAC)"), limpiarlo del título para que no se duplique
  if (author) {
    const escAuth = author.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    title = title.replace(new RegExp(`\\s*\\(${escAuth}\\s*\\)$`, "i"), "").trim();
  } else {
    const parenMatch = title.match(/^(.*?)\s*\(([^)]+)\)$/);
    if (parenMatch) {
      title = parenMatch[1].trim();
      author = typeof window.cleanAuthor === "function" ? window.cleanAuthor(parenMatch[2]) : parenMatch[2].trim();
    }
  }

  const cover = getCoverForSong(title, songData.cover || songData.coverUrl || "");
  const catSlug = (category || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, "");

  // Verificar si la canción ya está en el repertorio
  let repList = [];
  try {
    repList = JSON.parse(localStorage.getItem("repertorio") || "[]");
  } catch(e) {
    repList = [];
  }
  const songId = songData.id || window.generateStableSongId(title, author);
  const isInRep = repList.some(s => 
    (s.id && songId && s.id === songId) || 
    (s.title === title && (s.author || "").trim() === author.trim())
  );

  const coverHtml = cover ? `
    <img src="${escapeHtml(cover)}" class="song-cover-thumb" alt="${escapeHtml(title)}" loading="lazy" onerror="this.parentElement.innerHTML='<div class=\\'song-cover-fallback\\'><svg class=\\'music-icon\\' width=\\'18\\' height=\\'18\\' viewBox=\\'0 0 24 24\\' fill=\\'none\\' stroke=\\'currentColor\\' stroke-width=\\'2\\' stroke-linecap=\\'round\\' stroke-linejoin=\\'round\\'><path d=\\'M9 18V5l12-2v13\\'></path><circle cx=\\'6\\' cy=\\'18\\' r=\\'3\\'></circle><circle cx=\\'18\\' cy=\\'16\\' r=\\'3\\'></circle></svg></div>';">
  ` : `
    <div class="song-cover-fallback">
      <svg class="music-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M9 18V5l12-2v13"></path>
        <circle cx="6" cy="18" r="3"></circle>
        <circle cx="18" cy="16" r="3"></circle>
      </svg>
    </div>
  `;

  const shouldShowAuthor = !!(author && author.trim() && author.trim().toLowerCase() !== "desconocido" && author.trim().toLowerCase() !== displayCategory.toLowerCase());

  return `
    <div class="song-row-container">
      <div class="song-row-left">
        <div class="song-cover-box">
          ${coverHtml}
        </div>
        <div class="song-main-info">
          <h2 class="song-row-title">${escapeHtml(title)}</h2>
          ${shouldShowAuthor ? `<p class="song-row-subtitle">${escapeHtml(author.trim())}</p>` : ''}
          <span class="autor song-autor-hidden" aria-hidden="true" style="display:none !important; visibility:hidden !important; height:0 !important; width:0 !important; overflow:hidden !important; position:absolute !important; opacity:0 !important; pointer-events:none !important;">${author}</span>
        </div>
      </div>

      <div class="song-row-category-col">
        <span class="category-pill-tag cat-pill-${catSlug}" title="${escapeHtml(displayCategory)}">${escapeHtml(displayCategory)}</span>
      </div>

      <div class="song-row-actions" onclick="event.stopPropagation();">
        <button type="button" class="song-action-btn btn-song-add-rep ${isInRep ? 'added' : ''}" title="${isInRep ? 'En mi repertorio (clic para quitar)' : 'Añadir a mi repertorio'}" aria-label="Añadir al repertorio" data-title="${title.replace(/"/g, '&quot;')}" data-author="${author.replace(/"/g, '&quot;')}">
          ${isInRep ? `
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="20 6 9 17 4 12"></polyline>
            </svg>
          ` : `
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <line x1="12" y1="5" x2="12" y2="19"></line>
              <line x1="5" y1="12" x2="19" y2="12"></line>
            </svg>
          `}
        </button>
      </div>
    </div>
    <div class="lyrics-hidden" style="display:none;">${sanitizeLyricsHtml(lyrics)}</div>
  `;
};

window.upsertSongInApp = function(songPayload) {
  if (!songPayload || !songPayload.title) return;
  upsertCatalogEntry(songPayload);
  const container = document.getElementById("songsContainer");
  if (!container) return;

  const title = (songPayload.title || "").trim();
  const author = (songPayload.author || "").trim();
  const category = (songPayload.category || "Entrada").trim();
  const songId = songPayload.id || (window.generateStableSongId ? window.generateStableSongId(title, author) : "");
  const originalId = songPayload.originalId || "";
  const originalTitle = (songPayload.originalTitle || "").trim();

  let lyrics = songPayload.lyrics || "";
  if (lyrics.includes("&lt;") && (lyrics.includes("&lt;span") || lyrics.includes("&lt;pre") || lyrics.includes("&lt;b"))) {
    const txt = document.createElement("textarea");
    txt.innerHTML = lyrics;
    lyrics = txt.value;
  }
  lyrics = lyrics.replace(/<\/?pre[^>]*>/gi, "").trim();

  if (!lyrics.includes('class="chord"') && !lyrics.includes("class='chord'")) {
    lyrics = window.formatLyricsWithChords(lyrics);
  }
  lyrics = lyrics.replace(/<\/?pre[^>]*>/gi, "").trim();
  const audio = songPayload.audio || "";
  const youtube = songPayload.youtube || "";
  const tags = songPayload.tags || "";

  let list = (typeof allSongs !== "undefined" && Array.isArray(allSongs)) ? allSongs : (window.allSongs || []);

  const normTitle = title.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  const normAuthor = author ? author.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim() : "";
  const normOriginalTitle = originalTitle ? originalTitle.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim() : "";
  const originalAuthor = (songPayload.originalAuthor || "").trim();
  const normOriginalAuthor = originalAuthor ? originalAuthor.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim() : "";

  // Búsqueda precisa de elemento existente:
  // 1. Por ID único (songId u originalId)
  // 2. Si no hay ID coincidente, por Título Y Autor (nunca por título solo, para no sobrescribir canciones litúrgicas con el mismo nombre como Santo, Gloria, Cordero, etc.)
  let existingElem = list.find(s => {
    const sId = s.dataset.id || (typeof window.getSongInfo === "function" ? window.getSongInfo(s).id : "");
    if (songId && sId && sId === songId) return true;
    if (originalId && sId && sId === originalId) return true;

    const info = typeof window.getSongInfo === "function" ? window.getSongInfo(s) : null;
    const sTitle = info ? info.title.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim() : "";
    const sAuthor = info ? (info.author || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim() : "";

    // Si coincide título original y autor original
    if (normOriginalTitle && sTitle === normOriginalTitle) {
      if (normOriginalAuthor && sAuthor) {
        if (normOriginalAuthor === sAuthor) return true;
      } else if (!normOriginalAuthor && !sAuthor) {
        return true;
      }
    }

    // Coincidencia exacta por título Y autor
    if (sTitle && sTitle === normTitle) {
      if (normAuthor && sAuthor) {
        return normAuthor === sAuthor;
      }
      if (!normAuthor && !sAuthor) {
        return true;
      }
    }

    return false;
  });

  if (existingElem) {
    existingElem.dataset.category = category;
    existingElem.dataset.id = songId;
    existingElem.dataset.author = author;
    if (audio) existingElem.dataset.audio = audio;
    if (youtube) existingElem.dataset.youtube = youtube;
    if (tags) existingElem.dataset.tags = tags;
    if (songPayload.cover) existingElem.dataset.cover = songPayload.cover;
    existingElem.classList.add("song-row");
    existingElem.innerHTML = window.createSongRowHtml({
      id: songId,
      title: title,
      author: author,
      category: category,
      audio: audio,
      youtube: youtube,
      cover: songPayload.cover || "",
      lyrics: lyrics
    });

    // Eliminar del DOM y de allSongs únicamente duplicados EXACTOS (mismo ID o mismo Título Y Autor)
    list = list.filter(s => {
      if (s === existingElem) return true;
      const sId = s.dataset.id || (typeof window.getSongInfo === "function" ? window.getSongInfo(s).id : "");
      if (songId && sId && sId === songId) {
        s.remove();
        return false;
      }
      if (originalId && sId && sId === originalId) {
        s.remove();
        return false;
      }
      const info = typeof window.getSongInfo === "function" ? window.getSongInfo(s) : null;
      const sTitle = info ? info.title.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim() : "";
      const sAuthor = info ? (info.author || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim() : "";

      const authorMatch = (normAuthor && sAuthor && normAuthor === sAuthor) || (!normAuthor && !sAuthor);
      const exactTitleAuthorMatch = (sTitle === normTitle && authorMatch);
      if (exactTitleAuthorMatch) {
        s.remove();
        return false;
      }
      return true;
    });
    allSongs = list;
    window.allSongs = list;
  } else {
    const newDiv = document.createElement("div");
    newDiv.className = "song song-row";
    newDiv.dataset.category = category;
    newDiv.dataset.id = songId;
    newDiv.dataset.author = author;
    if (audio) newDiv.dataset.audio = audio;
    if (youtube) newDiv.dataset.youtube = youtube;
    if (tags) newDiv.dataset.tags = tags;
    if (songPayload.cover) newDiv.dataset.cover = songPayload.cover;
    newDiv.innerHTML = window.createSongRowHtml({
      id: songId,
      title: title,
      author: author,
      category: category,
      audio: audio,
      youtube: youtube,
      cover: songPayload.cover || "",
      lyrics: lyrics
    });

    newDiv.addEventListener("click", () => {
      window.abrirLetra(title, lyrics, author, "", audio, tags, null, null, youtube, category);
    });

    const addBtn = newDiv.querySelector(".add-repertorio");
    addBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      window.agregarAlRepertorio?.(title);
    });

    container.prepend(newDiv);
    list.unshift(newDiv);
    allSongs = list;
    window.allSongs = list;
  }

  if (typeof initSongButtons === "function") initSongButtons();
  if (typeof updateChordsVisibility === "function") updateChordsVisibility();

  // Si hay una categoría activa distinta de "todos", refrescar de inmediato
  // para que la canción no quede en la categoría antigua sino exclusivamente en la nueva
  if (currentCategory && currentCategory !== "todos") {
    if (typeof filterByCategory === "function") {
      filterByCategory(currentCategory);
    }
  } else {
    if (typeof showPage === "function" && typeof currentPage !== "undefined") {
      showPage(currentPage || 1);
    }
  }
};

window.filterToCategory = function(catCode) {
  if (!catCode) return;
  const clean = catCode.toString().trim()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

  // Limpiar input de búsqueda
  const sInput = document.getElementById("searchInput");
  if (sInput) {
    sInput.value = "";
  }

  // Asegurar vista de inicio (home)
  const viewHome = document.getElementById("view-home") || document.getElementById("viewHome");
  if (viewHome && viewHome.style.display === "none") {
    if (typeof window.switchView === "function") window.switchView("home");
  }

  // Buscar botón correspondiente en el carrusel de categorías
  const buttons = Array.from(document.querySelectorAll(".category-btn"));
  const match = buttons.find(b => {
    const bCat = (b.dataset.category || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    return bCat === clean;
  });

  if (match) {
    match.click();
  } else if (typeof filterByCategory === "function") {
    filterByCategory(catCode.toLowerCase());
  }

  if (typeof scrollToCategoryHeader === "function") {
    scrollToCategoryHeader();
  }
};

window.getSongTag = function(songSection, activeCategory) {
  if (songSection?.dataset && songSection.dataset.tags) {
    return songSection.dataset.tags.toUpperCase();
  }
  return "";
};

// Función global accesible desde cualquier módulo para obtener el catálogo completo de canciones
function createSongElement(song) {
  const title = (song.title || "").trim();
  const author = typeof window.cleanAuthor === "function" ? window.cleanAuthor(song.author || "") : (song.author || "").replace(/[()]/g, "").trim();
  const stableId = song.id || (typeof window.generateStableSongId === "function" ? window.generateStableSongId(title, author) : title.toLowerCase().replace(/[^a-z0-9]/g, "_"));
  
  const category = song.category || "Entrada";

  let lyrics = song.lyrics || "";
  if (lyrics && !lyrics.includes("<pre>") && !lyrics.includes("<div>")) {
    lyrics = `<pre>${lyrics}</pre>`;
  }

  const section = document.createElement("section");
  section.className = "song song-row";
  section.dataset.category = category;
  section.dataset.id = stableId;
  section.dataset.author = author;
  section.dataset.audio = song.audio || "";
  section.dataset.youtube = song.youtube || "";
  section.dataset.tags = song.tags || "";
  let ts = 0;
  const rawTs = song.createdAt || song.timestamp || song.updatedAt;
  if (rawTs) {
    if (typeof rawTs === "number") ts = rawTs;
    else if (typeof rawTs === "object") {
      if (typeof rawTs.toMillis === "function") ts = rawTs.toMillis();
      else if (typeof rawTs.toDate === "function") ts = rawTs.toDate().getTime();
      else if (typeof rawTs.seconds === "number") ts = rawTs.seconds * 1000;
    } else if (typeof rawTs === "string") {
      const p = Date.parse(rawTs);
      if (!isNaN(p)) ts = p;
    }
  }
  section.dataset.createdAt = ts ? String(ts) : "";
  section.dataset.timestamp = ts ? String(ts) : "";
  section.dataset.updatedAt = song.updatedAt ? String(song.updatedAt) : "";
  section._songData = song;

  section.innerHTML = window.createSongRowHtml({
    id: stableId,
    title: title,
    author: author,
    category: category,
    audio: song.audio || "",
    youtube: song.youtube || "",
    cover: song.cover || song.coverUrl || "",
    lyrics: lyrics
  });

  return section;
}

const BUILTIN_DEFAULT_SONGS = [];

async function loadSongs(files) {
  const container = document.getElementById("songsContainer");
  if (!container) return;

  // 1. Obtener canciones de memoria o almacenamiento local purgado
  let catalog = [];
  
  if (Array.isArray(window.rawCatalogSongs) && window.rawCatalogSongs.length > 0) {
    catalog = [...window.rawCatalogSongs];
  } else {
    try {
      const localCached = readLocalJSON(CATALOG_CACHE_KEY, []);
      if (Array.isArray(localCached) && localCached.length > 0) {
        catalog = localCached.filter(s => {
          const t = (s.title || "").toLowerCase().trim();
          const a = (s.author || "").toLowerCase().trim();
          return t !== "el señor es mi pastor" && a !== "salmo 22/23";
        });
        window.rawCatalogSongs = catalog;
      }
    } catch (e) {
      // Copia local ilegible: se queda el catálogo vacío
    }
  }

  // 2. Desduplicar en memoria y purgar cualquier residuo de canciones de prueba
  const seenKeys = new Set();
  const uniqueSongsData = [];
  catalog.forEach(s => {
    if (!s || !s.title) return;
    const titleNorm = (s.title || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
    const authorNorm = (s.author || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
    if (titleNorm === "el senor es mi pastor" && authorNorm.includes("salmo")) return;
    const key = s.id || (titleNorm + "--" + authorNorm);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      uniqueSongsData.push(s);
    }
  });

  // Guardar catálogo limpio en memoria
  window.rawCatalogSongs = uniqueSongsData;

  // 3. Crear elementos del DOM y ordenar según la regla inicial
  const songElements = uniqueSongsData.map(createSongElement);
  if (window.userManualSortActive && typeof window.sortSongsByCurrentCriteria === "function") {
    window.sortSongsByCurrentCriteria(songElements);
  } else {
    // Por defecto al cargar/refrescar la página:
    // Categoría "Todos" en orden aleatorio
    if (typeof window.shuffleSongs === "function") {
      window.shuffleSongs(songElements);
    }
  }

  allSongs = songElements;
  window.allSongs = songElements;

  // 4. Inserción directa en el DOM o estado de carga mientras consulta Firestore
  if (songElements.length > 0) {
    container.replaceChildren(...songElements);
    initSongButtons();
    initSearch();
    currentPage = 1;
    showPage(1);
    updateChordsVisibility();
    if (window.lucide) window.lucide.createIcons();
  } else {
    // Si no hay canciones en caché local todavía, mostrar un estado de carga limpio
    const loadingBox = document.createElement("div");
    loadingBox.id = "cloudSongsInitialLoader";
    loadingBox.innerHTML = `
      <div style="display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 60px 20px; color: #94a3b8; gap: 14px; width: 100%;">
        <svg class="spin-animation" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="animation: spin 1s linear infinite;">
          <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
        </svg>
        <span style="font-size: 0.92rem; font-weight: 500; font-family: 'Poppins', sans-serif;">Cargando cantos desde la base de datos...</span>
      </div>
    `;
    container.replaceChildren(loadingBox);
  }

  // 5. Carga y sincronización autoritativa desde Firestore para TODOS (con o sin sesión)
  if (typeof window.loadCloudSongs === "function" && isFirebaseReal && db && (typeof navigator === "undefined" || navigator.onLine !== false)) {
    window.loadCloudSongs().then(() => {
      const loader = document.getElementById("cloudSongsInitialLoader");
      if (loader && allSongs.length === 0) {
        showPage(1);
      }
    }).catch(() => {
      const loader = document.getElementById("cloudSongsInitialLoader");
      if (loader && allSongs.length === 0) {
        showPage(1);
      }
    });
  }

  // 6. Notificar si había un enlace compartido
  if (typeof window.chequearImportacionCompartida === "function") {
    window.chequearImportacionCompartida();
  }

  // 7. Si la vista activa es el índice, refrescar
  const viewIndiceEl = document.getElementById("view-indice");
  if (viewIndiceEl && viewIndiceEl.style.display !== "none" && typeof window.renderizarSeccionIndice === "function") {
    window.renderizarSeccionIndice();
  }
}

/* ==========================================================================
   SISTEMA DE CANCIONES SIN INTERNET (100% AUTOMÁTICO EN SEGUNDO PLANO)
   Guarda y sincroniza silenciosamente el catálogo para que la aplicación,
   la búsqueda y las letras funcionen permanentemente sin conexión.
   ========================================================================== */
function initOfflineSongsSystem() {
  async function autoSyncOfflineCatalog() {
    try {
      let list = Array.isArray(window.rawCatalogSongs) && window.rawCatalogSongs.length > 0 
        ? window.rawCatalogSongs 
        : (typeof window.getGlobalSongsList === "function" ? window.getGlobalSongsList() : []);

      if (list.length === 0 && Array.isArray(BUILTIN_DEFAULT_SONGS)) {
        list = BUILTIN_DEFAULT_SONGS;
      }

      persistCatalogCache(list);
      localStorage.setItem("voxdei_offline_catalog_saved", "true");
      localStorage.setItem("voxdei_offline_saved_count", String(list.length));
      localStorage.setItem("voxdei_offline_saved_date", new Date().toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' }));

      // Guardar recursos web en CacheStorage para disponibilidad total sin conexión
      if (typeof window !== "undefined" && "caches" in window) {
        try {
          const cache = await caches.open("voxdei-offline-v1");
          // allSettled: si un archivo falta, los demás igual se guardan (addAll falla todo por uno solo)
          await Promise.allSettled([
            "./",
            "index.html",
            "Principal.css",
            "Principal.js",
            "songs-catalog.json",
            "Principal/VoxDei.png",
            "Principal/VoxDeiBlanco.png"
          ].map((u) => cache.add(u)));
        } catch (e) {
          // Sin CacheStorage: la app funciona igual, solo sin copia para uso sin internet
        }
      }
    } catch (err) {
      console.warn("Auto offline sync status:", err);
    }
  }

  // Al volver la conexión, se vuelve a guardar el catálogo
  window.addEventListener("online", autoSyncOfflineCatalog);

  // Sincronización automática silenciosa
  autoSyncOfflineCatalog();
}
window.initOfflineSongsSystem = initOfflineSongsSystem;

window.updateAllRepertoireButtons = function() {
  let currentRep = [];
  try {
    currentRep = JSON.parse(localStorage.getItem("repertorio") || "[]");
  } catch (e) {
    currentRep = [];
  }

  document.querySelectorAll(".song").forEach(songSection => {
    const addRepBtn = songSection.querySelector(".btn-song-add-rep");
    if (!addRepBtn) return;

    const info = (typeof window.getSongInfo === "function") ? window.getSongInfo(songSection) : {};
    const title = (info.title || songSection.querySelector(".song-row-title")?.textContent || "").trim();
    const author = (info.author || songSection.dataset.author || "").trim();
    const songId = info.id || songSection.dataset.id || (typeof window.generateStableSongId === "function" ? window.generateStableSongId(title, author) : "");

    const normT = title.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
    const normA = author.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();

    const isInRep = currentRep.some(s => {
      if (s.id && songId && s.id === songId) return true;
      const sT = (s.title || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
      const sA = (s.author || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
      return sT === normT && (sA === normA || !normA || !sA);
    });

    if (isInRep) {
      addRepBtn.classList.add("added");
      addRepBtn.setAttribute("title", "En mi repertorio (clic para quitar)");
      addRepBtn.innerHTML = `
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="20 6 9 17 4 12"></polyline>
        </svg>
      `;
    } else {
      addRepBtn.classList.remove("added");
      addRepBtn.setAttribute("title", "Añadir a mi repertorio");
      addRepBtn.innerHTML = `
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <line x1="12" y1="5" x2="12" y2="19"></line>
          <line x1="5" y1="12" x2="19" y2="12"></line>
        </svg>
      `;
    }
  });

  const btnPopupAddRep = document.getElementById("btnPopupAddRep");
  const curTitle = (document.getElementById("popupTitulo")?.textContent || "").trim().toLowerCase();
  const inRep = currentRep.some(s => (s.title || "").trim().toLowerCase() === curTitle);

  if (btnPopupAddRep) {
    const repText = btnPopupAddRep.querySelector(".rep-text");
    if (inRep) {
      btnPopupAddRep.classList.add("in-rep");
      if (repText) repText.textContent = "En Repertorio";
    } else {
      btnPopupAddRep.classList.remove("in-rep");
      if (repText) repText.textContent = "Repertorio";
    }
  }

  const popupOptionRep = document.getElementById("btnPopupOptionRepertoire");
  const popupOptionRepText = document.getElementById("popupOptionRepText");
  const popupOptionRepIcon = document.getElementById("popupOptionRepIcon");
  if (popupOptionRep) {
    if (inRep) {
      popupOptionRep.classList.add("in-rep");
      if (popupOptionRepText) popupOptionRepText.textContent = "Quitar del repertorio";
      if (popupOptionRepIcon) popupOptionRepIcon.setAttribute("data-lucide", "check");
    } else {
      popupOptionRep.classList.remove("in-rep");
      if (popupOptionRepText) popupOptionRepText.textContent = "Añadir al repertorio";
      if (popupOptionRepIcon) popupOptionRepIcon.setAttribute("data-lucide", "plus");
    }
    if (window.lucide) window.lucide.createIcons();
  }
};

function initSongButtons() {
  document.querySelectorAll(".song").forEach(songSection => {
    songSection.classList.add("song-row");

    const info = window.getSongInfo(songSection);
    const title = info.title || "";
    const author = info.author || "";
    const lyrics = songSection.querySelector(".lyrics-hidden, .lyrics, .lyrics1")?.innerHTML.trim() || "";
    const audio = songSection.dataset.audio || "";
    const youtube = songSection.dataset.youtube || "";
    const tags = songSection.dataset.tags || "";
    const category = songSection.dataset.category || "";

    // Clic en la fila completa abre la canción
    songSection.onclick = (e) => {
      if (e.target.closest(".song-row-actions") || e.target.closest("button")) return;
      window.abrirLetra(title, lyrics, author, "", audio, tags, null, null, youtube, category);
    };

    // Botón directo en la fila: Añadir / Quitar del repertorio (+)
    const addRepBtn = songSection.querySelector(".btn-song-add-rep");

    const toggleRepertorioState = (e) => {
      if (e) e.stopPropagation();

      let currentRep = JSON.parse(localStorage.getItem("repertorio")) || [];
      const songId = info.id || songSection.dataset.id || window.generateStableSongId(title, author);
      const index = currentRep.findIndex(s => 
        (s.id && songId && s.id === songId) || 
        (s.title === title && (s.author || "").trim() === author.trim())
      );

      if (index === -1) {
        const type = songSection.dataset.type || "";
        currentRep.push({ id: songId, title, author, lyrics, type, audio, tags, category });
        setActiveRepertorio(currentRep);
      } else {
        currentRep.splice(index, 1);
        setActiveRepertorio(currentRep);
      }

      window.updateAllRepertoireButtons();
      if (typeof window.renderRepertorioList === "function") window.renderRepertorioList();
    };

    if (addRepBtn) {
      addRepBtn.onclick = toggleRepertorioState;
    }
  });

  window.updateAllRepertoireButtons();
}

// Cerrar menús desplegables al hacer clic afuera
document.addEventListener("click", () => {
  document.querySelectorAll(".song-dropdown-menu").forEach(d => (d.style.display = "none"));
  document.querySelectorAll(".saved-rep-options-dropdown").forEach(d => (d.style.display = "none"));
});

/* ========================
   10. MODO CLARO / OSCURO
======================== */
onDomReady(() => {
  // Manejo de la pantalla de inicio (Splash Launch Screen)
  const splash = document.getElementById("splashScreen");
  if (splash) {
    setTimeout(() => {
      splash.classList.add("fade-out");
      setTimeout(() => {
        splash.remove();
      }, 550);
    }, 1500); // 1.5s de duración premium
  }

  if (window.lucide) window.lucide.createIcons();
  const themeToggle = document.getElementById("themeToggle");
  
  let savedTheme = "light";
  try {
    savedTheme = localStorage.getItem("theme") || "light";
  } catch (e) {
    // Almacenamiento bloqueado: se usa el tema claro por defecto
  }

  if (savedTheme !== "dark") {
    document.body.classList.add("light-mode");
  } else {
    document.body.classList.remove("light-mode");
  }
  
  if (themeToggle) {
    const isLight = document.body.classList.contains("light-mode");
    themeToggle.innerHTML = isLight 
      ? `${SVG_MOON} Modo Oscuro` 
      : `${SVG_SUN} Modo Claro`;
  }

  // Inicializar icono de acordes
  updateChordsVisibility();

  themeToggle?.addEventListener("click", (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (typeof window.toggleAppTheme === "function") {
      window.toggleAppTheme(true);
    }
  });

  window.updateLogos = function() {
    const isLight = document.body.classList.contains("light-mode");
    document.querySelectorAll("img[data-light]").forEach(logo => {
      const lightSrc = logo.getAttribute("data-light");
      const darkSrc = logo.getAttribute("data-dark");
      if (isLight && lightSrc) {
        logo.setAttribute("src", lightSrc);
      } else if (!isLight && darkSrc) {
        logo.setAttribute("src", darkSrc);
      }
    });
  };
  window.updateAppLogos = window.updateLogos;
  window.updateLogos();

  loadSongs();
  if (typeof initOfflineSongsSystem === "function") {
    initOfflineSongsSystem();
  }

  // Botón Flotante Redondo con + para agregar o editar canción (Estilo Image 1)
  document.getElementById("btnFloatingAddSong")?.addEventListener("click", () => {
    if (typeof window.openNewSongSheet === "function") {
      window.openNewSongSheet();
    } else if (typeof window.openSongEditorModal === "function") {
      window.openSongEditorModal(null);
    }
  });

  // Selector "Ordenar por" (Aleatorio, Más recientes, A-Z, Z-A, Autor)
  // Al entrar se muestra "Aleatorio" y las canciones salen mezcladas; el orden elegido solo se aplica
  // cuando el usuario lo escoge en la lista.
  const sortSelectEl = document.getElementById("sortSongsSelect");
  if (sortSelectEl) {
    sortSelectEl.selectedIndex = 0;
    sortSelectEl.value = "random";
    window.userManualSortActive = false;
    try {
      localStorage.removeItem("voxdei_song_sort_order");
    } catch (e) {
      // Almacenamiento bloqueado: no hay orden guardado que borrar
    }

    sortSelectEl.addEventListener("change", function() {
      const wantsRandom = this.value === "random";
      window.userManualSortActive = !wantsRandom;
      this.dataset.userChanged = "true";

      if (wantsRandom) {
        window.shuffleSongs(allSongs);
        if (filteredSongs.length > 0) window.shuffleSongs(filteredSongs);
      } else if (typeof window.sortSongsByCurrentCriteria === "function") {
        window.sortSongsByCurrentCriteria(allSongs);
        if (filteredSongs.length > 0) {
          window.sortSongsByCurrentCriteria(filteredSongs);
        }
      }

      const container = document.getElementById("songsContainer");
      if (container) {
        const activeList = filteredSongs.length > 0 ? filteredSongs : allSongs;
        activeList.forEach(song => container.appendChild(song));
      }
      showPage(1);
    });
  }
});

/* ===============================
   11. POPUP DE LETRAS & AJUSTES
=============================== */
(function(){
  window.tamañoFuente = localStorage.getItem("fontSize") ? parseInt(localStorage.getItem("fontSize")) : (window.innerWidth < 600 ? 14 : 16);
  window.espaciadoLinea = parseFloat(localStorage.getItem("lineSpacing")) || 1.6;
  window.originalPopupLyrics = "";
  let hideTimer = null;

  const settingsWrapper = document.getElementById("popupSettingsWrapper");
  const settingsBtn = document.getElementById("popupSettingsBtn");
  const settingsMenu = document.getElementById("settingsMenu");
  
  const btnToolSize = document.getElementById("btnToolSize");
  const btnToolSpacing = document.getElementById("btnToolSpacing");
  const btnToolTranspose = document.getElementById("btnToolTranspose");
  const btnToolNotation = document.getElementById("btnToolNotation");
  const btnToolColumns = document.getElementById("btnToolColumns");
  const btnToolAudio = document.getElementById("btnToolAudio");
  const menuItemAudio = document.getElementById("menuItemAudio");
  const btnToolYoutube = document.getElementById("btnToolYoutube");
  const menuItemYoutube = document.getElementById("menuItemYoutube");
  
  const panelSize = document.getElementById("panelSize");
  const panelSpacing = document.getElementById("panelSpacing");
  const panelTranspose = document.getElementById("panelTranspose");
  const panelAudio = document.getElementById("panelAudio");
  
  const sizeSlider = document.getElementById("fontSizeSlider");
  const spacingSlider = document.getElementById("lineSpacingSlider");
  const audioProgress = document.getElementById("audioProgress");
  const audioTime = document.getElementById("audioTime");
  const transposeValueDisplay = document.getElementById("transposeValue");
  const btnTransposeUp = document.getElementById("btnTransposeUp");
  const btnTransposeDown = document.getElementById("btnTransposeDown");
  const btnDownloadImage = document.getElementById("btnDownloadImage");
  
  const popupBody = document.getElementById("captureArea");
  const popupLetraEl = document.getElementById("popupLetra");

  const deactivateAllPanels = () => {
    panelSize?.classList.remove("active");
    panelSpacing?.classList.remove("active");
    panelTranspose?.classList.remove("active");
    panelAudio?.classList.remove("active");
    btnToolSize?.classList.remove("active");
    btnToolSpacing?.classList.remove("active");
    btnToolTranspose?.classList.remove("active");
    btnToolAudio?.classList.remove("active");
    btnToolYoutube?.classList.remove("active");
    document.querySelectorAll(".menu-item-container").forEach(c => c.classList.remove("active-container"));
  };

  // Helper de eventos táctiles optimizado para evitar retrasos de 300ms y resolver conflictos de eventos en móviles
  function addTapListener(element, callback) {
    if (!element) return;
    let touchMoved = false;
    let touchStartTime = 0;
    let lastTriggerTime = 0;

    const handleAction = (e) => {
      const now = Date.now();
      if (now - lastTriggerTime < 300) return;
      lastTriggerTime = now;
      callback(e);
    };

    element.addEventListener("touchstart", (e) => {
      touchMoved = false;
      touchStartTime = Date.now();
    }, { passive: true });

    element.addEventListener("touchmove", (e) => {
      touchMoved = true;
    }, { passive: true });

    element.addEventListener("touchend", (e) => {
      if (!touchMoved && (Date.now() - touchStartTime < 350)) {
        e.preventDefault();
        e.stopPropagation();
        handleAction(e);
      }
    });

    element.addEventListener("click", (e) => {
      e.stopPropagation();
      handleAction(e);
    });
  }

  window.adjustPopupWidth = () => {
    // Width is now handled statically and beautifully by CSS media queries
  };

  window.addEventListener("resize", () => {
    window.adjustPopupWidth && window.adjustPopupWidth();
  });

  function getSongNotesStorageKey(title, author) {
    if (!title) return null;
    if (typeof author === "undefined" || author === null || author === "") {
      author = window.currentOpenedSongAuthor || document.getElementById("popupAutor")?.textContent?.trim() || "";
    }
    const cleanTitle = title.trim().toLowerCase().replace(/\s+/g, "_");
    const cleanAuthor = author ? author.trim().toLowerCase().replace(/\s+/g, "_") : "";

    return cleanAuthor ? ("song_notes_" + cleanTitle + "_" + cleanAuthor) : ("song_notes_" + cleanTitle);
  }

  function checkSongNotesBadge(title, author) {
    const dot = document.getElementById("notesBadgeDot");
    if (!dot) return;
    if (typeof author === "undefined" || author === null || author === "") {
      author = window.currentOpenedSongAuthor || document.getElementById("popupAutor")?.textContent?.trim() || "";
    }
    const key = getSongNotesStorageKey(title, author);
    if (!key) {
      dot.style.display = "none";
      return;
    }
    let raw = localStorage.getItem(key);
    if (!raw && author) {
      const legacyKey = "song_notes_" + title.trim().toLowerCase().replace(/\s+/g, "_");
      const legacyRaw = localStorage.getItem(legacyKey);
      if (legacyRaw) raw = legacyRaw;
    }
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if ((parsed.keyNotes && parsed.keyNotes.trim()) || (parsed.textNotes && parsed.textNotes.trim())) {
          dot.style.display = "block";
          return;
        }
      } catch (e) {
        // Notas guardadas ilegibles: se oculta el punto de aviso
      }
    }
    dot.style.display = "none";
  }

  function resetHideTimer() {
    const notesWrapper = document.getElementById("popupNotesWrapper");
    const notesModal = document.getElementById("popupSongNotesModal");
    const activeToolPanel = document.querySelector(".tool-panel.active");

    if (settingsMenu?.classList.contains("active") || notesModal?.classList.contains("active") || activeToolPanel) {
        clearTimeout(hideTimer);
        return;
    }
    notesWrapper?.classList.remove("hidden-fab");

    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
        if (!settingsMenu?.classList.contains("active") && !notesModal?.classList.contains("active") && !document.querySelector(".tool-panel.active")) {
          notesWrapper?.classList.add("hidden-fab");
        }
    }, 3000);
  }

  // Las flechas de navegación solo se muestran brevemente al abrir canción y luego desaparecen a botón invisible
  window.triggerNavArrowsDisplay = function() {
    const navPrev = document.getElementById("btnPopupPrevSong");
    const navNext = document.getElementById("btnPopupNextSong");
    navPrev?.classList.remove("hidden-nav");
    navNext?.classList.remove("hidden-nav");
    clearTimeout(window._navArrowsHideTimer);
    window._navArrowsHideTimer = setTimeout(() => {
      navPrev?.classList.add("hidden-nav");
      navNext?.classList.add("hidden-nav");
    }, 1800);
  };

  /* =========================================================
     SISTEMA DE NAVEGACIÓN SECUENCIAL DE CANCIONES (SWIPE / FLECHAS)
  ========================================================== */
  window.currentSongSequence = [];
  window.currentSongIndex = -1;

  window.normalizeSongData = function(item) {
    if (!item) return null;
    
    // Si es un elemento HTML (.song o .saved-rep-song-item)
    if (item instanceof HTMLElement || (item && item.nodeType === 1)) {
      const h2 = item.querySelector("h2, .song-title-text, .saved-rep-song-title");
      let title = item.dataset.title || "";
      if (!title && h2) {
        const titleTextEl = h2.querySelector(".song-title-text");
        if (titleTextEl) {
          title = titleTextEl.textContent.trim();
        } else {
          const h2Clone = h2.cloneNode(true);
          h2Clone.querySelectorAll("small, span, div, p, .autor").forEach(el => el.remove());
          title = h2Clone.textContent.trim();
        }
      }

      const autorElement = item.querySelector(".autor, small.autor, small, .saved-rep-song-author");
      let author = item.dataset.author || "";
      if (!author && autorElement) {
        author = autorElement.textContent.trim().replace(/^\(|\)$/g, "").trim();
      }

      const lyricsEl = item.querySelector(".lyrics-hidden, .lyrics, .lyrics1");
      let lyrics = item.dataset.lyrics || "";
      if (!lyrics && lyricsEl) {
        lyrics = lyricsEl.innerHTML.trim();
      }

      let type = item.dataset.type || "";
      let rawAudio = item.dataset.audio || "";
      let youtube = item.dataset.youtube || "";
      let audio = rawAudio;
      if (!youtube && window.isYouTubeUrl(rawAudio)) {
        youtube = rawAudio;
        audio = "";
      }
      let tags = item.dataset.tags || (typeof window.getSongTag === "function" ? window.getSongTag(item) : "");

      let category = item.dataset.category || "";

      let cover = item.dataset.cover || item.querySelector?.(".song-cover-thumb")?.src || (typeof window.getCoverForSong === "function" ? window.getCoverForSong(title) : "") || "";

      // Si falta la letra o info, buscar en allSongs como fallback de precisión
      if ((!lyrics || !author || !category || !cover) && title && window.allSongs) {
        const match = window.allSongs.find(s => {
          const info = typeof window.getSongInfo === "function" ? window.getSongInfo(s) : null;
          return info && info.title && info.title.toLowerCase().trim() === title.toLowerCase().trim();
        });
        if (match) {
          const matchInfo = window.getSongInfo(match);
          if (!lyrics) lyrics = matchInfo.lyrics;
          if (!author) author = matchInfo.author;
          if (!type) type = matchInfo.type;
          if (!audio) audio = matchInfo.audio;
          if (!youtube) youtube = matchInfo.youtube;
          if (!tags) tags = matchInfo.tags;
          if (!category) category = match.dataset.category || "";
          if (!cover) cover = matchInfo.cover || match.dataset.cover || match.querySelector?.(".song-cover-thumb")?.src || "";
        }
      }

      return { title, lyrics, author, type, audio, youtube, tags, category, cover };
    } 
    // Si es un objeto JS (canción de repertorio guardado o activo)
    else if (typeof item === "object") {
      const resolved = (typeof window.resolveSong === "function" ? window.resolveSong(item) : item) || item;
      let rawAudio = resolved.audio || "";
      let youtube = resolved.youtube || "";
      let audio = rawAudio;
      if (!youtube && window.isYouTubeUrl(rawAudio)) {
        youtube = rawAudio;
        audio = "";
      }
      return {
        title: resolved.title || "",
        lyrics: resolved.lyrics || "",
        author: resolved.author || "",
        type: resolved.type || "",
        audio: audio,
        youtube: youtube,
        tags: resolved.tags || "",
        category: resolved.category || "",
        cover: resolved.cover || resolved.coverUrl || (typeof window.getCoverForSong === "function" ? window.getCoverForSong(resolved.title) : "") || ""
      };
    }
    return null;
  };

  window.updateSongNavigationUI = function() {
    const btnPrev = document.getElementById("btnPopupPrevSong");
    const btnNext = document.getElementById("btnPopupNextSong");

    const seq = window.currentSongSequence || [];
    const idx = window.currentSongIndex;

    if (seq.length > 1 && idx >= 0) {
      if (btnPrev) {
        btnPrev.style.display = "";
        btnPrev.classList.toggle("disabled", idx <= 0);
      }
      if (btnNext) {
        btnNext.style.display = "";
        btnNext.classList.toggle("disabled", idx >= seq.length - 1);
      }
    } else {
      if (btnPrev) btnPrev.style.display = "none";
      if (btnNext) btnNext.style.display = "none";
    }
  };

  window.navigatePopupSong = function(direction) {
    if (!window.currentSongSequence || window.currentSongSequence.length <= 1) return;
    const newIndex = window.currentSongIndex + direction;
    if (newIndex < 0 || newIndex >= window.currentSongSequence.length) return;

    // Detener audio actual si está sonando al cambiar de canto
    if (currentAudio) {
      try {
        currentAudio.pause();
        currentAudio.currentTime = 0;
        if (currentAudioBtn) {
          currentAudioBtn.classList.remove("playing");
          if (currentAudioBtn.id === "btnToolAudio") currentAudioBtn.innerHTML = SVG_PLAY;
        }
        currentAudio = null;
        currentAudioBtn = null;
      } catch (err) {
        // El audio ya estaba detenido: no hay nada más que hacer
      }
    }

    const item = window.currentSongSequence[newIndex];
    const songData = window.normalizeSongData(item);

    if (songData) {
      window.abrirLetra(
        songData.title,
        songData.lyrics,
        songData.author,
        songData.type,
        songData.audio,
        songData.tags,
        window.currentSongSequence,
        newIndex,
        songData.youtube,
        songData.category
      );

      // Desplazar suavemente el popup al inicio superior
      const popupTexto = document.getElementById("popupTexto");
      const captureArea = document.getElementById("captureArea");
      if (popupTexto) popupTexto.scrollTop = 0;
      if (captureArea) captureArea.scrollTop = 0;
    }
  };

  window.abrirLetra = function(titulo, letraHtml, autor, tipo, audioUrl, tags, sequence, index, youtubeUrl, category) {
    const popup = document.getElementById("popupLetra");
    if (!popup) return;
    
    // Determinar secuencia de canciones
    if (Array.isArray(sequence) && sequence.length > 0 && typeof index === "number") {
      window.currentSongSequence = sequence;
      window.currentSongIndex = index;
    } else {
      const savedDetail = document.getElementById("saved-repertorio-detail");
      const viewRepertorio = document.getElementById("viewRepertorio");
      
      if (savedDetail && savedDetail.style.display !== "none" && window.currentSavedRepertorioId) {
        const saved = JSON.parse(localStorage.getItem("saved_repertorios")) || [];
        const target = saved.find(r => r.id === window.currentSavedRepertorioId);
        if (target && target.songs && target.songs.length > 0) {
          window.currentSongSequence = target.songs;
          window.currentSongIndex = target.songs.findIndex(s => {
            const res = (typeof window.resolveSong === "function" ? window.resolveSong(s) : s) || s;
            return res.title.toLowerCase().trim() === (titulo || "").toLowerCase().trim();
          });
          if (window.currentSongIndex === -1) window.currentSongIndex = 0;
        }
      } else if (viewRepertorio && viewRepertorio.style.display !== "none") {
        const repActiveTab = document.getElementById("tabRepertorioActivo");
        if (repActiveTab && repActiveTab.classList.contains("active")) {
          const activeRep = JSON.parse(localStorage.getItem("repertorio")) || [];
          if (activeRep.length > 0) {
            window.currentSongSequence = activeRep;
            window.currentSongIndex = activeRep.findIndex(s => {
              const res = (typeof window.resolveSong === "function" ? window.resolveSong(s) : s) || s;
              return res.title.toLowerCase().trim() === (titulo || "").toLowerCase().trim();
            });
            if (window.currentSongIndex === -1) window.currentSongIndex = 0;
          }
        }
      } else {
        const visibleSongs = Array.from(document.querySelectorAll("#songsContainer .song")).filter(s => {
          return s.offsetWidth > 0 || s.offsetHeight > 0 || getComputedStyle(s).display !== "none";
        });
        if (visibleSongs.length > 0) {
          window.currentSongSequence = visibleSongs;
          window.currentSongIndex = visibleSongs.findIndex(s => {
            const h2 = s.querySelector("h2");
            const songTitle = h2 ? (h2.querySelector(".song-title-text")?.textContent.trim() || h2.textContent.trim()) : "";
            return songTitle.toLowerCase().trim() === (titulo || "").toLowerCase().trim();
          });
          if (window.currentSongIndex === -1) window.currentSongIndex = 0;
        }
      }
    }

    // Actualizar UI de navegación lateral
    window.updateSongNavigationUI();

    // Obtener la etiqueta visual de forma unificada y premium
    let displayTag = tags || "";
    const sElem = Array.from(document.querySelectorAll(".song")).find(s => {
      const info = window.getSongInfo(s);
      return info && info.title === titulo;
    });
    if (sElem) {
      displayTag = window.getSongTag(sElem);
    }
    
    let tagHtml = "";
    if (displayTag) {
      tagHtml = `<span class="song-tag">${displayTag.toUpperCase()}</span>`;
    }

    document.getElementById("popupTitulo").textContent = titulo;
    document.getElementById("popupAutor").textContent = autor;
    
    const tagContainer = document.getElementById("popupTagContainer");
    if (tagContainer) {
      tagContainer.innerHTML = tagHtml;
    }

    let effectiveAudio = audioUrl || "";
    let effectiveYoutube = youtubeUrl || "";

    if (!effectiveYoutube && window.isYouTubeUrl(effectiveAudio)) {
      effectiveYoutube = effectiveAudio;
      effectiveAudio = "";
    }

    if (menuItemAudio && btnToolAudio) {
        const audioProgress = document.getElementById("audioProgress");
        const audioTime = document.getElementById("audioTime");

        if (effectiveAudio && !window.isYouTubeUrl(effectiveAudio)) {
            menuItemAudio.style.display = "flex";
            btnToolAudio.onclick = (e) => {
                e.stopPropagation();
                window.toggleAudio(effectiveAudio, btnToolAudio);
            };
            // Reset icon if it was playing another song
            if (currentAudio && currentAudio.dataset.url === effectiveAudio) {
                if (!currentAudio.paused) {
                    btnToolAudio.classList.add("playing");
                    btnToolAudio.innerHTML = SVG_PAUSE;
                }
                if (audioProgress) {
                    audioProgress.max = currentAudio.duration || 100;
                    audioProgress.value = currentAudio.currentTime;
                }
            } else {
                btnToolAudio.classList.remove("playing");
                btnToolAudio.innerHTML = SVG_PLAY;
                if (audioProgress) audioProgress.value = 0;
                if (audioTime) audioTime.textContent = "0:00";
            }
        } else {
            menuItemAudio.style.display = "none";
        }
    }

    if (menuItemYoutube && btnToolYoutube) {
        if (effectiveYoutube) {
            menuItemYoutube.style.display = "flex";
            btnToolYoutube.title = "Ver / Escuchar en YouTube";
            btnToolYoutube.setAttribute("aria-label", "Ver / Escuchar en YouTube");
            btnToolYoutube.onclick = (e) => {
                e.stopPropagation();
                window.open(effectiveYoutube, "_blank", "noopener,noreferrer");
            };
        } else {
            menuItemYoutube.style.display = "none";
        }
    }

    // Configurar barras de Audio y YouTube directas del lector
    const readerAudioBar = document.getElementById("readerAudioBar");
    const readerYoutubeBar = document.getElementById("readerYoutubeBar");
    const categoryDisplay = document.getElementById("popupCategoryDisplay");

    if (readerAudioBar) {
      if (effectiveAudio && !window.isYouTubeUrl(effectiveAudio)) {
        readerAudioBar.style.display = "flex";
      } else {
        readerAudioBar.style.display = "none";
      }
    }

    if (readerYoutubeBar) {
      if (effectiveYoutube) {
        readerYoutubeBar.style.display = "flex";
      } else {
        readerYoutubeBar.style.display = "none";
      }
    }

    if (categoryDisplay) {
      const catDisplayName = window.getCategoryDisplayName ? window.getCategoryDisplayName(category) : category;
      categoryDisplay.textContent = catDisplayName ? `· ${catDisplayName}` : "";
    }

    // Menú Más Opciones (3 puntitos) en el Lector
    const popupMoreDropdown = document.getElementById("popupMoreDropdown");
    if (popupMoreDropdown) popupMoreDropdown.style.display = "none";
    const btnPopupMoreOptions = document.getElementById("btnPopupMoreOptions");
    if (btnPopupMoreOptions) btnPopupMoreOptions.setAttribute("aria-expanded", "false");

    let rep = JSON.parse(localStorage.getItem("repertorio")) || [];
    const isInRep = rep.some(s => (s.title || "").toLowerCase().trim() === (titulo || "").toLowerCase().trim());
    const popupOptionRep = document.getElementById("btnPopupOptionRepertoire");
    const popupOptionRepText = document.getElementById("popupOptionRepText");
    const popupOptionRepIcon = document.getElementById("popupOptionRepIcon");
    if (popupOptionRep) {
      if (isInRep) {
        popupOptionRep.classList.add("in-rep");
        if (popupOptionRepText) popupOptionRepText.textContent = "Quitar del repertorio";
        if (popupOptionRepIcon) popupOptionRepIcon.setAttribute("data-lucide", "check");
      } else {
        popupOptionRep.classList.remove("in-rep");
        if (popupOptionRepText) popupOptionRepText.textContent = "Añadir al repertorio";
        if (popupOptionRepIcon) popupOptionRepIcon.setAttribute("data-lucide", "plus");
      }
    }

    const btnPopupOptionEdit = document.getElementById("btnPopupOptionEdit");
    if (btnPopupOptionEdit) {
      const isEditor = typeof window.isCurrentUserEditor === "function" && window.isCurrentUserEditor();
      btnPopupOptionEdit.style.display = isEditor ? "flex" : "none";
    }

    // Botón Repertorio en el Lector (compatibilidad)
    const btnPopupAddRep = document.getElementById("btnPopupAddRep");
    if (btnPopupAddRep) {
      const repText = btnPopupAddRep.querySelector(".rep-text");
      if (isInRep) {
        btnPopupAddRep.classList.add("in-rep");
        if (repText) repText.textContent = "En Repertorio";
      } else {
        btnPopupAddRep.classList.remove("in-rep");
        if (repText) repText.textContent = "Repertorio";
      }

      btnPopupAddRep.onclick = (e) => {
        e.stopPropagation();
        let curRep = JSON.parse(localStorage.getItem("repertorio")) || [];
        const idx = curRep.findIndex(s => (s.title || "").toLowerCase().trim() === (titulo || "").toLowerCase().trim());
        if (idx === -1) {
          curRep.push({ title: titulo, author: autor, lyrics: letraHtml, type: tipo, audio: effectiveAudio, youtube: effectiveYoutube, category: category });
          setActiveRepertorio(curRep);
        } else {
          curRep.splice(idx, 1);
          setActiveRepertorio(curRep);
        }
        if (typeof window.updateAllRepertoireButtons === "function") window.updateAllRepertoireButtons();
        else if (typeof initSongButtons === "function") initSongButtons();
        if (window.lucide) window.lucide.createIcons();
      };
    }

    // Cerrar panel de notas si estuviera abierto de otra canción
    const readerInlineNotes = document.getElementById("readerInlineNotes");
    if (readerInlineNotes) readerInlineNotes.style.display = "none";
    const savedNote = localStorage.getItem("voxdei_note_" + titulo) || "";
    const notesBadge = document.getElementById("notesBadgeDot");
    if (notesBadge) notesBadge.style.display = savedNote.trim() ? "inline-block" : "none";
    const noteKey = "song_notes_" + titulo.trim().toLowerCase().replace(/\s+/g, "_");
    const hasNote = savedNote.trim() || Object.keys(localStorage).some(k => k === noteKey || k.startsWith(noteKey + "_"));
    const noteOption = document.getElementById("btnPopupOptionNote");
    if (noteOption) noteOption.style.display = hasNote ? "" : "none";

    if (!letraHtml.includes('class="chord"') && !letraHtml.includes("class='chord'")) {
        letraHtml = window.formatLyricsWithChords(letraHtml);
    }
    window.originalPopupLyrics = letraHtml;
    
    window.transposeOffset = 0;
    if (transposeValueDisplay) transposeValueDisplay.textContent = "0";
    window.resetMyView();

    settingsMenu?.classList.remove("active");
    settingsBtn?.classList.remove("active");
    deactivateAllPanels();
    btnToolColumns?.classList.remove("active");
    const popupTextoEl = document.getElementById("popupTexto");
    popupTextoEl?.classList.remove("multi-column");
    popupTextoEl?.closest(".popup-content")?.classList.remove("multi-column-active");
    window.adjustPopupWidth();

    if(sizeSlider) sizeSlider.value = window.tamañoFuente;
    if(spacingSlider) spacingSlider.value = window.espaciadoLinea;
    if(btnToolNotation) btnToolNotation.textContent = window.chordNotation === "english" ? "C" : "Do";

    window.renderPopupLyrics();
    window.currentOpenedSongTitle = titulo;
    window.currentOpenedSongAuthor = autor || "";
    const songCover = sElem?.dataset?.cover || sElem?.querySelector?.(".song-cover-thumb")?.src || (window.getCoverForSong ? window.getCoverForSong(titulo) : "");
    window.currentOpenedSongData = {
      title: titulo,
      lyrics: letraHtml,
      author: autor || "",
      type: tipo || "",
      audio: effectiveAudio || "",
      tags: displayTag || "",
      youtube: effectiveYoutube || "",
      category: category || (sElem ? sElem.dataset.category : "") || "",
      cover: songCover
    };

    const btnEditCurrentSong = document.getElementById("btnEditCurrentSong");
    if (btnEditCurrentSong) {
      btnEditCurrentSong.style.display = (window.isCurrentUserEditor?.() && window.getActiveViewMode?.() === "editor") ? "inline-flex" : "none";
    }

    checkSongNotesBadge(titulo, autor);
    popup.classList.add("active");
    if (window.lucide) window.lucide.createIcons();
    resetHideTimer();
    window.triggerNavArrowsDisplay?.();
  };

  window.cerrarLetra = () => {
    document.getElementById("popupLetra")?.classList.remove("active");
    const popupMoreDropdown = document.getElementById("popupMoreDropdown");
    if (popupMoreDropdown) popupMoreDropdown.style.display = "none";
    const btnPopupMoreOptions = document.getElementById("btnPopupMoreOptions");
    if (btnPopupMoreOptions) btnPopupMoreOptions.setAttribute("aria-expanded", "false");
    clearTimeout(hideTimer);
    
    // Detener audio al cerrar el popup
    if (currentAudio) {
        currentAudio.pause();
        currentAudio.currentTime = 0;
        if (currentAudioBtn) {
            currentAudioBtn.classList.remove("playing");
            if (currentAudioBtn.id === "btnToolAudio") currentAudioBtn.innerHTML = SVG_PLAY;
            else updateIcon(currentAudioBtn, "play");
        }
        const audioProgress = document.getElementById("audioProgress");
        const audioTime = document.getElementById("audioTime");
        if (audioProgress) audioProgress.value = 0;
        if (audioTime) audioTime.textContent = "0:00";
        currentAudio = null;
        currentAudioBtn = null;
    }
  };

  addTapListener(settingsBtn, (e) => {
    const isActive = settingsBtn.classList.toggle("active");
    settingsMenu?.classList.toggle("active");
    if (!isActive) {
        deactivateAllPanels();
        btnToolColumns?.classList.remove("active");
        resetHideTimer();
    } else clearTimeout(hideTimer);
  });

  addTapListener(btnToolSize, (e) => {
    const wasActive = btnToolSize.classList.contains("active");
    deactivateAllPanels();
    if (!wasActive) {
      btnToolSize.classList.add("active");
      panelSize?.classList.add("active");
      btnToolSize.closest(".menu-item-container")?.classList.add("active-container");
    }
  });

  addTapListener(btnToolSpacing, (e) => {
    const wasActive = btnToolSpacing.classList.contains("active");
    deactivateAllPanels();
    if (!wasActive) {
      btnToolSpacing.classList.add("active");
      panelSpacing?.classList.add("active");
      btnToolSpacing.closest(".menu-item-container")?.classList.add("active-container");
    }
  });

  addTapListener(btnToolTranspose, (e) => {
    const wasActive = btnToolTranspose.classList.contains("active");
    deactivateAllPanels();
    if (!wasActive) {
      btnToolTranspose.classList.add("active");
      panelTranspose?.classList.add("active");
      btnToolTranspose.closest(".menu-item-container")?.classList.add("active-container");
    }
  });

  addTapListener(btnTransposeUp, (e) => {
    window.transposeOffset++;
    if (transposeValueDisplay) transposeValueDisplay.textContent = (window.transposeOffset > 0 ? "+" : "") + window.transposeOffset;
    window.renderPopupLyrics();
  });

  addTapListener(btnTransposeDown, (e) => {
    window.transposeOffset--;
    if (transposeValueDisplay) transposeValueDisplay.textContent = (window.transposeOffset > 0 ? "+" : "") + window.transposeOffset;
    window.renderPopupLyrics();
  });

  document.getElementById("btnReaderZoomIn")?.addEventListener("click", () => {
    window.tamañoFuente = Math.min(26, (window.tamañoFuente || 16) + 1);
    localStorage.setItem("fontSize", window.tamañoFuente);
    const textoElem = document.getElementById("popupTexto");
    if (textoElem) textoElem.style.setProperty("font-size", window.tamañoFuente + "px", "important");
  });

  document.getElementById("btnReaderZoomOut")?.addEventListener("click", () => {
    window.tamañoFuente = Math.max(11, (window.tamañoFuente || 16) - 1);
    localStorage.setItem("fontSize", window.tamañoFuente);
    const textoElem = document.getElementById("popupTexto");
    if (textoElem) textoElem.style.setProperty("font-size", window.tamañoFuente + "px", "important");
  });

  const toggleChordsBtn = document.getElementById("btnToggleChordsReader");
  toggleChordsBtn?.addEventListener("click", () => {
    const isHidden = document.body.classList.toggle("hide-chords");
    toggleChordsBtn.classList.toggle("active", !isHidden);
    if (isHidden) {
      showToast("Acordes ocultos (modo solo letra)", "info");
    } else {
      showToast("Acordes visibles", "info");
    }
  });

  addTapListener(btnToolNotation, (e) => {
      window.chordNotation = window.chordNotation === "english" ? "latin" : "english";
      localStorage.setItem("chordNotation", window.chordNotation);
      btnToolNotation.textContent = window.chordNotation === "english" ? "C" : "Do";
      window.renderPopupLyrics();
  });

  addTapListener(btnToolColumns, (e) => {
    const popupTexto = document.getElementById("popupTexto");
    if (popupTexto) {
      const isMulti = popupTexto.classList.toggle("multi-column");
      btnToolColumns.classList.toggle("active", isMulti);
      popupTexto.closest(".popup-content")?.classList.toggle("multi-column-active", isMulti);
      window.adjustPopupWidth();
    }
  });

  addTapListener(btnToolAudio, (e) => {
    // Si el panel ya está activo, solo toggleamos el audio
    if (panelAudio?.classList.contains("active")) {
        // El toggle ya se maneja en el onclick dinámico de abrirLetra
    } else {
        deactivateAllPanels();
        panelAudio?.classList.add("active");
        btnToolAudio.classList.add("active");
        btnToolAudio.closest(".menu-item-container")?.classList.add("active-container");
    }
  });

  audioProgress?.addEventListener("input", (e) => {
    if (currentAudio) {
        currentAudio.currentTime = e.target.value;
    }
  });

  sizeSlider?.addEventListener("input", (e) => {
    window.tamañoFuente = parseInt(e.target.value);
    localStorage.setItem("fontSize", window.tamañoFuente);
    const textoElem = document.getElementById("popupTexto");
    if (textoElem) {
        textoElem.style.setProperty("font-size", window.tamañoFuente + "px", "important");
    }
  });

  spacingSlider?.addEventListener("input", (e) => {
    window.espaciadoLinea = parseFloat(e.target.value);
    localStorage.setItem("lineSpacing", window.espaciadoLinea);
    const textoElem = document.getElementById("popupTexto");
    if (textoElem) {
        textoElem.style.lineHeight = window.espaciadoLinea;
    }
  });

  document.querySelectorAll(".tool-panel").forEach(panel => {
    panel.addEventListener("click", (e) => e.stopPropagation());
    panel.addEventListener("touchstart", (e) => e.stopPropagation(), { passive: true });
    panel.addEventListener("mousedown", (e) => e.stopPropagation());
  });

  btnDownloadImage?.addEventListener("click", async () => {
    if (!window.htmlToImage) {
        showToast("La librería de descarga aún no está lista.", "warning");
        return;
    }

    const originalContent = btnDownloadImage.innerHTML;
    btnDownloadImage.innerHTML = `<svg class="animate-spin" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="animation: spin 1s linear infinite; display: inline-block; vertical-align: middle;"><circle cx="12" cy="12" r="10" stroke="currentColor" stroke-opacity="0.25" stroke-dasharray="30 10"></circle></svg>`;
    btnDownloadImage.style.pointerEvents = "none";

    try {
        const titulo = document.getElementById("popupTitulo").textContent.trim();
        const autor = document.getElementById("popupAutor").textContent.trim();
        const lyricsHtml = document.getElementById("popupTexto").innerHTML;
        const transpInfo = document.getElementById("popupTranspInfo").textContent.trim();
        const currentLineHeight = window.espaciadoLinea || 1.65;

        // Obtener el tag de la canción en pantalla
        const tagContainer = document.getElementById("popupTagContainer");
        const activeTagText = tagContainer ? tagContainer.textContent.trim() : "";

        // 1. Analizar longitud de líneas y volumen para adaptabilidad Premium sin cortes
        const rawLines = lyricsHtml.split(/\r?\n/);
        
        // Helper para medir caracteres visibles (excluyendo spans de acordes)
        function getVisibleCharLength(htmlLine) {
            const clean = htmlLine
                .replace(/<[^>]+>/g, "")
                .replace(/&nbsp;/g, " ")
                .replace(/&amp;/g, "&")
                .replace(/&lt;/g, "<")
                .replace(/&gt;/g, ">");
            return clean.length;
        }

        const maxLineChars = rawLines.reduce((max, line) => Math.max(max, getVisibleCharLength(line)), 0);
        const rawLinesCount = rawLines.length;

        // Decidir si usar 2 columnas de forma inteligente y automática:
        // - Si está activado manualmente en pantalla.
        // - Si el volumen vertical es grande (> 28 líneas) para que quepa todo de forma compacta y elegante.
        const popupTextoElem = document.getElementById("popupTexto");
        const isUserMultiColumn = popupTextoElem?.classList?.contains("multi-column") || false;
        let use2Columns = isUserMultiColumn || (rawLinesCount > 28);

        const leftRightPadding = 120; // 60px izquierdo/derecho
        const defaultPageWidth = 800;
        const columnGap = 40;
        
        let optimalFontSize = 15; // Empezamos en 15px (letra normal legible)
        let determinedCardWidth = defaultPageWidth;

        if (use2Columns) {
            // Ancho predeterminado de columna en 800px de página: (800 - 120 - 40) / 2 = 320px
            // Medimos ancho en base al carácter monospace (aprox. 0.6 * optimalFontSize)
            const requiredColWidthAt15 = maxLineChars * 15 * 0.6;
            
            if (requiredColWidthAt15 <= 320) {
                optimalFontSize = 15;
            } else {
                // Buscamos un tamaño de fuente de hasta 8pt / 11px
                const possibleFontSize = 320 / (maxLineChars * 0.6);
                if (possibleFontSize >= 11) {
                    optimalFontSize = possibleFontSize;
                } else {
                    // Si cae por debajo de 8pt (11px), fijamos en exactamente 11px (8pt)
                    optimalFontSize = 11;
                    // Y ampliamos la tarjeta de captura para alojar cómodamente las 2 columnas y evitar saltos
                    const necessaryColWidth = maxLineChars * 11 * 0.6 + 15;
                    determinedCardWidth = Math.ceil(necessaryColWidth * 2 + columnGap + leftRightPadding);
                }
            }
        } else {
            // Evaluamos para 1 columna (ancho disponible = 800 - 120 = 680px)
            const requiredWidthAt15 = maxLineChars * 15 * 0.6;
            if (requiredWidthAt15 <= 680) {
                optimalFontSize = 15;
            } else {
                const possibleFontSize = 680 / (maxLineChars * 0.6);
                if (possibleFontSize >= 11) {
                    optimalFontSize = possibleFontSize;
                } else {
                    // Si a 11px (8pt) sigue siendo extremadamente grande, por directriz:
                    // "reduce las letras hasta un 8 y si ves que la letra sigue siendo grande recién aplicas la de 2 columnas"
                    use2Columns = true;
                    // Evaluamos fuente para las nuevas 2 columnas
                    const possibleColFontSize = 320 / (maxLineChars * 0.6);
                    if (possibleColFontSize >= 11) {
                        optimalFontSize = possibleColFontSize;
                    } else {
                        optimalFontSize = 11;
                        const necessaryColWidth = maxLineChars * 11 * 0.6 + 15;
                        determinedCardWidth = Math.ceil(necessaryColWidth * 2 + columnGap + leftRightPadding);
                    }
                }
            }
        }

        const isSinAcordes = popupTextoElem?.classList?.contains("sin-acordes") || false;

        // Crear una envoltura invisible de tamaño cero con overflow: hidden para alojar la tarjeta de captura.
        // Esto resuelve de raíz los problemas donde las coordenadas negativas extremas o fuera de pantalla
        // hacen que el motor de renderizado del navegador optimice y entregue imágenes vacías/transparentes.
        const renderWrapper = document.createElement("div");
        renderWrapper.style.cssText = `
            width: 0;
            height: 0;
            overflow: hidden;
            position: fixed;
            top: 0;
            left: 0;
            z-index: -99999;
            pointer-events: none;
            margin: 0;
            padding: 0;
        `;

        const captureCard = document.createElement("div");
        captureCard.className = "single-capture-sheet";
        captureCard.style.cssText = `
            width: ${determinedCardWidth}px !important;
            height: auto !important;
            position: relative !important;
            display: block !important;
            opacity: 1 !important;
            visibility: visible !important;
            padding: 55px 60px !important;
        `;
        
        if (use2Columns) {
            captureCard.classList.add("multi-column-active");
        }

        captureCard.innerHTML = `
            <div class="capture-card-inner">
                <div class="capture-card-header">
                    <span class="choir-branding">CORO JUVENIL SALESIANO VOX DEI</span>
                    <h1 class="capture-card-title">${titulo}</h1>
                    ${autor ? `<p class="capture-card-author">${autor}</p>` : ""}
                    ${activeTagText ? `<span class="capture-card-badge">${activeTagText}</span>` : ""}
                    ${transpInfo ? `<p class="capture-card-transp">${transpInfo}</p>` : ""}
                </div>
                <div class="capture-card-divider"></div>
                <pre class="capture-card-lyrics ${isSinAcordes ? "sin-acordes" : ""} ${use2Columns ? "multi-column-active" : ""}" 
                     style="font-size: ${optimalFontSize}px !important; line-height: ${(currentLineHeight * 1.15).toFixed(2)} !important;">${lyricsHtml}</pre>
                <div class="capture-card-footer">
                    <span>Generado digitalmente por el Cancionero Vox Dei</span>
                    <p class="copyright">© 2026 Vox Dei. Todos los derechos reservados.</p>
                </div>
            </div>
        `;

        renderWrapper.appendChild(captureCard);
        document.body.appendChild(renderWrapper);

        // Esperar fuentes y dar un respiro al render
        if (document.fonts) await document.fonts.ready;
        await new Promise(resolve => setTimeout(resolve, 600));

        // Capturar usando html-to-image de forma limpia
        const dataUrl = await window.htmlToImage.toPng(captureCard, {
            width: determinedCardWidth,
            height: captureCard.scrollHeight || captureCard.offsetHeight || 900,
            pixelRatio: 2.5, // Ultra HD nítido
            backgroundColor: "#ffffff",
            cacheBust: true,
            style: {
                transform: "none",
                left: "0",
                top: "0",
                position: "relative"
            }
        });

        // Enlace de descarga automática
        const link = document.createElement("a");
        const safeName = titulo.toUpperCase().replace(/[^A-Z0-9]/g, "_");
        link.download = `VOX_DEI_${safeName}.png`;
        link.href = dataUrl;
        link.click();

        // Limpieza de DOM de raíz
        document.body.removeChild(renderWrapper);
    } catch (error) {
        console.error("Error al generar la imagen PNG:", error);
        showToast("Ocurrió un error al descargar la canción en formato de imagen de alta calidad.", "error");
    } finally {
        btnDownloadImage.innerHTML = originalContent;
        btnDownloadImage.style.pointerEvents = "auto";
    }
  });

  /* =========================================================
     MENÚ DE MÁS OPCIONES EN LECTOR (3 PUNTITOS)
     - Descargar canción en imagen de alta fidelidad
     - Añadir / Quitar del repertorio con sincronización global
     - Editar canción (Exclusivo para administradores/editores)
  ========================================================== */
  const btnPopupMoreOptions = document.getElementById("btnPopupMoreOptions");
  const popupMoreDropdown = document.getElementById("popupMoreDropdown");
  const btnPopupOptionDownload = document.getElementById("btnPopupOptionDownload");
  const btnPopupOptionRepertoire = document.getElementById("btnPopupOptionRepertoire");
  const btnPopupOptionEdit = document.getElementById("btnPopupOptionEdit");

  if (btnPopupMoreOptions && popupMoreDropdown) {
    btnPopupMoreOptions.addEventListener("click", (e) => {
      e.stopPropagation();
      const isVisible = popupMoreDropdown.style.display === "flex";
      popupMoreDropdown.style.display = isVisible ? "none" : "flex";
      btnPopupMoreOptions.setAttribute("aria-expanded", !isVisible);
      if (window.lucide) window.lucide.createIcons();
    });

    document.addEventListener("click", (e) => {
      if (popupMoreDropdown.style.display === "flex" && !popupMoreDropdown.contains(e.target) && !btnPopupMoreOptions.contains(e.target)) {
        popupMoreDropdown.style.display = "none";
        btnPopupMoreOptions.setAttribute("aria-expanded", "false");
      }
    });
  }

  btnPopupOptionDownload?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (popupMoreDropdown) popupMoreDropdown.style.display = "none";
    document.getElementById("btnDownloadImage")?.click();
  });

  btnPopupOptionRepertoire?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (popupMoreDropdown) popupMoreDropdown.style.display = "none";

    const titulo = (document.getElementById("popupTitulo")?.textContent || "").trim();
    const autor = (document.getElementById("popupAutor")?.textContent || "").replace(/[()]/g, "").trim();
    if (!titulo) return;

    let curRep = JSON.parse(localStorage.getItem("repertorio")) || [];
    const idx = curRep.findIndex(s => (s.title || "").toLowerCase().trim() === titulo.toLowerCase().trim());
    if (idx === -1) {
      curRep.push({
        title: titulo,
        author: autor,
        lyrics: window.originalPopupLyrics || document.getElementById("popupTexto")?.innerText || "",
        type: window.currentOpenedSongData?.type || "",
        audio: window.currentOpenedSongData?.audio || "",
        youtube: window.currentOpenedSongData?.youtube || "",
        category: window.currentOpenedSongData?.category || ""
      });
      setActiveRepertorio(curRep);
      if (typeof showToast === "function") showToast(`"${titulo}" añadida a tu repertorio.`, "success");
    } else {
      curRep.splice(idx, 1);
      setActiveRepertorio(curRep);
      if (typeof showToast === "function") showToast(`"${titulo}" quitada de tu repertorio.`, "info");
    }

    if (typeof window.updateAllRepertoireButtons === "function") {
      window.updateAllRepertoireButtons();
    } else if (typeof initSongButtons === "function") {
      initSongButtons();
    }
    if (window.lucide) window.lucide.createIcons();
  });

  btnPopupOptionEdit?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (popupMoreDropdown) popupMoreDropdown.style.display = "none";

    if (typeof window.isCurrentUserEditor === "function" && !window.isCurrentUserEditor()) {
      if (typeof showToast === "function") showToast("Acceso exclusivo para el administrador.", "warning");
      return;
    }

    const songDataToEdit = window.currentOpenedSongData || {
      title: document.getElementById("popupTitulo")?.textContent?.trim() || "",
      author: document.getElementById("popupAutor")?.textContent?.replace(/[()]/g, "")?.trim() || "",
      lyrics: window.originalPopupLyrics || document.getElementById("popupTexto")?.innerText || "",
      category: document.getElementById("popupCategoryDisplay")?.textContent?.replace(/^[·\s]+/, "") || ""
    };

    if (typeof window.cerrarLetra === "function") {
      window.cerrarLetra();
    }
    if (typeof window.openSongEditorModal === "function") {
      window.openSongEditorModal(songDataToEdit);
    }
  });

  popupBody?.addEventListener("scroll", resetHideTimer, { passive: true });
  popupLetraEl?.addEventListener("click", resetHideTimer);
  popupLetraEl?.addEventListener("touchstart", resetHideTimer, { passive: true });

  document.addEventListener("click", (e) => {
    if (settingsMenu?.classList.contains("active") && !settingsWrapper?.contains(e.target)) {
      settingsMenu?.classList.remove("active");
      settingsBtn?.classList.remove("active");
      deactivateAllPanels();
      resetHideTimer();
    }
  });

  /* =========================================================
     SISTEMA DE CUADERNO DE ENSAYO Y NOTAS (EVENT LISTENERS)
  ========================================================== */
  const btnNotesFab = document.getElementById("btnPopupOptionNote");
  const popupSongNotesModal = document.getElementById("popupSongNotesModal");
  const closeNotesModalBtn = document.getElementById("closeNotesModalBtn");
  const btnCloseNotesModal = document.getElementById("btnCloseNotesModal");
  const notesSongTitleSub = document.getElementById("notesSongTitleSub");
  const notesKeyInput = document.getElementById("notesKeyInput");
  const notesRichEditor = document.getElementById("notesRichEditor");
  const btnSyncCurrentTranspose = document.getElementById("btnSyncCurrentTranspose");
  const btnInsertOnlyLyrics = document.getElementById("btnInsertOnlyLyrics");
  const btnInsertLyricsAndChords = document.getElementById("btnInsertLyricsAndChords") || document.getElementById("btnInsertChords");
  const btnClearNotes = document.getElementById("btnClearNotes");
  const btnSaveNotes = document.getElementById("btnSaveNotes");

  btnNotesFab?.addEventListener("click", (e) => {
    e.stopPropagation();
    const songTitle = window.currentOpenedSongTitle || document.getElementById("popupTitulo")?.textContent?.trim() || "";
    const songAuthor = window.currentOpenedSongAuthor || document.getElementById("popupAutor")?.textContent?.trim() || "";
    if (!songTitle) return;

    const modalTitle = document.getElementById("songNotesModalTitle");
    if (modalTitle) modalTitle.textContent = songTitle.toUpperCase();
    if (notesSongTitleSub) {
      notesSongTitleSub.textContent = songAuthor ? `(${songAuthor})` : "cuaderno de ensayo";
    }

    const key = getSongNotesStorageKey(songTitle, songAuthor);
    let loadedKey = "";
    let loadedRich = "";

    if (key) {
      let raw = localStorage.getItem(key);
      if (!raw && songAuthor) {
        const legacyKey = "song_notes_" + songTitle.trim().toLowerCase().replace(/\s+/g, "_");
        raw = localStorage.getItem(legacyKey);
      }
      if (raw) {
        try {
          const data = JSON.parse(raw);
          loadedKey = data.keyNotes || "";
          loadedRich = data.richNotes || (data.textNotes ? data.textNotes.replace(/\n/g, "<br>") : "");
        } catch (e) {
          loadedRich = raw;
        }
      }
    }

    if (notesKeyInput) notesKeyInput.value = loadedKey;
    if (notesRichEditor) notesRichEditor.innerHTML = loadedRich;

    window.initialNotesState = {
      key: loadedKey,
      rich: loadedRich
    };

    setReadOnlyMode(false);
    hideAllPopovers();

    // Colapsar el menú de herramientas flotante
    const settingsMenu = document.getElementById("popupSettingsMenu");
    const settingsBtn = document.getElementById("popupSettingsBtn");
    settingsMenu?.classList.remove("active");
    settingsBtn?.classList.remove("active");

    // Asegurar apertura al frente (por encima de la letra)
    if (popupSongNotesModal) {
      popupSongNotesModal.style.zIndex = "100000";
      popupSongNotesModal.style.display = "flex";
      popupSongNotesModal.classList.add("active");
    }
    if (window.lucide) window.lucide.createIcons();
    setTimeout(() => {
      notesRichEditor?.focus();
    }, 150);
  });

  /* =========================================================
     MANEJO DE TECLADO MÓVIL EN CUADERNO DE NOTAS
     Ajusta la posición para que la barra de herramientas quede pegada al teclado (Imagen 2)
  ========================================================== */
  function updateNotesMobileKeyboardLayout() {
    if (!popupSongNotesModal || !popupSongNotesModal.classList.contains("active")) return;

    const card = popupSongNotesModal.querySelector(".song-notes-card");
    if (!card) return;

    const isMobile = window.innerWidth <= 768 || ('ontouchstart' in window);
    const vv = window.visualViewport;
    const activeEl = document.activeElement;
    const isEditing = activeEl && (activeEl === notesRichEditor || activeEl === notesKeyInput || card.contains(activeEl));

    // Si está en móvil y se detecta reducción de altura por el teclado o foco activo en editor
    const keyboardDetected = isMobile && (isEditing || (vv && window.innerHeight - vv.height > 100));

    if (keyboardDetected && vv) {
      popupSongNotesModal.classList.add("keyboard-open");
      card.classList.add("keyboard-open");

      // Posicionar el modal acorde al área visible del visualViewport
      popupSongNotesModal.style.position = "fixed";
      popupSongNotesModal.style.top = `${vv.offsetTop}px`;
      popupSongNotesModal.style.left = `${vv.offsetLeft}px`;
      popupSongNotesModal.style.width = `${vv.width}px`;
      popupSongNotesModal.style.height = `${vv.height}px`;

      card.style.maxHeight = `${vv.height}px`;
      card.style.height = `${vv.height}px`;

      // Scroll para mantener el cursor visible
      if (notesRichEditor && activeEl === notesRichEditor) {
        try {
          const sel = window.getSelection();
          if (sel && sel.rangeCount > 0) {
            const range = sel.getRangeAt(0);
            const rect = range.getBoundingClientRect();
            const editorRect = notesRichEditor.getBoundingClientRect();
            if (rect && (rect.bottom > editorRect.bottom || rect.top < editorRect.top)) {
              const targetNode = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
              targetNode?.scrollIntoView({ behavior: "smooth", block: "nearest" });
            }
          }
        } catch (e) {
          // El elemento ya no está en pantalla: el desplazamiento es solo una ayuda visual
        }
      }
    } else {
      resetNotesMobileKeyboardLayout();
    }
  }

  function resetNotesMobileKeyboardLayout() {
    if (!popupSongNotesModal) return;
    const card = popupSongNotesModal.querySelector(".song-notes-card");
    
    popupSongNotesModal.classList.remove("keyboard-open");
    if (card) card.classList.remove("keyboard-open");

    popupSongNotesModal.style.position = "";
    popupSongNotesModal.style.top = "";
    popupSongNotesModal.style.left = "";
    popupSongNotesModal.style.width = "";
    popupSongNotesModal.style.height = "";

    if (card) {
      card.style.maxHeight = "";
      card.style.height = "";
    }
  }

  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", updateNotesMobileKeyboardLayout);
    window.visualViewport.addEventListener("scroll", updateNotesMobileKeyboardLayout);
  }
  window.addEventListener("resize", updateNotesMobileKeyboardLayout);

  [notesRichEditor, notesKeyInput].forEach(elem => {
    elem?.addEventListener("focus", () => {
      setTimeout(updateNotesMobileKeyboardLayout, 50);
      setTimeout(updateNotesMobileKeyboardLayout, 250);
    });
    elem?.addEventListener("blur", () => {
      setTimeout(updateNotesMobileKeyboardLayout, 100);
    });
  });

  const hideAllPopovers = () => {
    if (notesColorPopover) notesColorPopover.style.display = "none";
    if (notesTagsPopover) notesTagsPopover.style.display = "none";
    if (notesInsertPopover) notesInsertPopover.style.display = "none";
  };

  const closeNotesModal = () => {
    if (popupSongNotesModal) {
      popupSongNotesModal.classList.remove("active");
      popupSongNotesModal.style.display = "none";
    }
    resetNotesMobileKeyboardLayout();
    hideAllPopovers();
    resetHideTimer();
  };

  function hasUnsavedNotesChanges() {
    if (!notesKeyInput || !notesRichEditor) return false;
    const currentKey = notesKeyInput ? notesKeyInput.value : "";
    const currentRich = notesRichEditor ? notesRichEditor.innerHTML : "";
    const initialKey = window.initialNotesState ? window.initialNotesState.key : "";
    const initialRich = window.initialNotesState ? window.initialNotesState.rich : "";
    return currentKey !== initialKey || currentRich !== initialRich;
  }

  const tryCloseNotesModal = async () => {
    if (hasUnsavedNotesChanges()) {
      const confirmed = await showConfirmModal({
        title: "¿Salir sin guardar?",
        message: "Tienes modificaciones no guardadas en tu cuaderno de ensayo. ¿Deseas salir y descartar los cambios?",
        confirmText: "Descartar cambios",
        cancelText: "Seguir editando",
        danger: true,
        icon: "alert-triangle"
      });
      if (!confirmed) return;

      // Revertir a la versión inicial
      if (notesKeyInput) notesKeyInput.value = window.initialNotesState ? window.initialNotesState.key : "";
      if (notesRichEditor) notesRichEditor.innerHTML = window.initialNotesState ? window.initialNotesState.rich : "";
    }
    closeNotesModal();
  };

  closeNotesModalBtn?.addEventListener("click", tryCloseNotesModal);
  btnCloseNotesModal?.addEventListener("click", tryCloseNotesModal);

  popupSongNotesModal?.addEventListener("click", (e) => {
    if (e.target === popupSongNotesModal) tryCloseNotesModal();
  });

  // Estado de Modo Solo Lectura (Opcional, desactivado por defecto)
  let isReadOnlyMode = false;
  const btnToggleReadOnlyNotes = document.getElementById("btnToggleReadOnlyNotes");

  function setReadOnlyMode(readOnly) {
    isReadOnlyMode = readOnly;
    if (!notesRichEditor) return;

    if (isReadOnlyMode) {
      notesRichEditor.setAttribute("contenteditable", "false");
      notesRichEditor.classList.add("read-only-mode");
      if (btnToggleReadOnlyNotes) {
        btnToggleReadOnlyNotes.className = "btn-read-only-icon read-only-on";
        btnToggleReadOnlyNotes.innerHTML = `<i data-lucide="book-open"></i>`;
        btnToggleReadOnlyNotes.title = "Modo lectura activo. Toca para pasar a modo edición";
      }
    } else {
      notesRichEditor.setAttribute("contenteditable", "true");
      notesRichEditor.classList.remove("read-only-mode");
      if (btnToggleReadOnlyNotes) {
        btnToggleReadOnlyNotes.className = "btn-read-only-icon read-only-off";
        btnToggleReadOnlyNotes.innerHTML = `<i data-lucide="book-open"></i>`;
        btnToggleReadOnlyNotes.title = "Modo edición activo. Toca para pasar a modo lectura";
      }
      notesRichEditor.focus();
    }
    if (window.lucide) window.lucide.createIcons();
  }

  // Toggle al hacer clic en el botón de modo
  btnToggleReadOnlyNotes?.addEventListener("click", () => {
    setReadOnlyMode(!isReadOnlyMode);
  });

  // Función helper para asegurar que se pase a modo edición al pulsar una herramienta
  function ensureEditMode() {
    if (isReadOnlyMode) {
      setReadOnlyMode(false);
    }
  }

  // Triggers de los Popovers Flotantes (Color, Etiquetas, Inserción)
  const btnToggleColorPopover = document.getElementById("btnToggleColorPopover");
  const notesColorPopover = document.getElementById("notesColorPopover");
  const btnCloseColorPopover = document.getElementById("btnCloseColorPopover");
  const currentColorDot = document.getElementById("currentColorDot");
  const currentColorIconT = document.getElementById("currentColorIconT");
  const notesCustomColorInput = document.getElementById("notesCustomColorInput");

  const btnToggleTagsPopover = document.getElementById("btnToggleTagsPopover");
  const notesTagsPopover = document.getElementById("notesTagsPopover");

  const btnToggleInsertPopover = document.getElementById("btnToggleInsertPopover");
  const notesInsertPopover = document.getElementById("notesInsertPopover");

  // Toggle Popover de Color
  btnToggleColorPopover?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!notesColorPopover) return;
    const isVisible = notesColorPopover.style.display !== "none";
    hideAllPopovers();
    if (!isVisible) notesColorPopover.style.display = "flex";
  });

  btnCloseColorPopover?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (notesColorPopover) notesColorPopover.style.display = "none";
  });

  // Toggle Popover de Etiquetas
  btnToggleTagsPopover?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!notesTagsPopover) return;
    const isVisible = notesTagsPopover.style.display !== "none";
    hideAllPopovers();
    if (!isVisible) notesTagsPopover.style.display = "flex";
  });

  // Toggle Popover de Inserción
  btnToggleInsertPopover?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!notesInsertPopover) return;
    const isVisible = notesInsertPopover.style.display !== "none";
    hideAllPopovers();
    if (!isVisible) notesInsertPopover.style.display = "flex";
  });

  // Cerrar todos los popovers al hacer clic fuera
  document.addEventListener("click", (e) => {
    const isClickInsidePopover = e.target.closest(".notes-floating-panel") || 
                                 e.target.closest(".song-notes-toolbar-minimal");
    if (!isClickInsidePopover) {
      hideAllPopovers();
    }
  });

  // Selección de colores en el popover
  document.querySelectorAll(".notes-color-popover .btn-fmt-color").forEach(btn => {
    btn.addEventListener("click", () => {
      ensureEditMode();
      const color = btn.getAttribute("data-color");
      if (color && color !== "inherit") {
        document.execCommand("foreColor", false, color);
        if (currentColorDot) currentColorDot.style.background = color;
        if (currentColorIconT) currentColorIconT.style.borderBottomColor = color;
      } else {
        document.execCommand("removeFormat", false, null);
        if (currentColorDot) currentColorDot.style.background = "#3b82f6";
        if (currentColorIconT) currentColorIconT.style.borderBottomColor = "#3b82f6";
      }
      hideAllPopovers();
    });
  });

  // Color personalizado
  notesCustomColorInput?.addEventListener("input", (e) => {
    ensureEditMode();
    const color = e.target.value;
    if (color) {
      document.execCommand("foreColor", false, color);
      if (currentColorDot) currentColorDot.style.background = color;
      if (currentColorIconT) currentColorIconT.style.borderBottomColor = color;
    }
  });

  // Copiar tono en pantalla al campo "Tono de Ensayo"
  btnSyncCurrentTranspose?.addEventListener("click", () => {
    const offset = window.transposeOffset || 0;
    const originalKey = getOriginalKey(window.originalPopupLyrics);
    const currentKey = getTransposedKeyName(window.originalPopupLyrics, offset);
    
    let formattedText = "";
    if (offset === 0) {
      formattedText = originalKey ? `${originalKey} (Tono Original)` : "Tono Original";
    } else {
      const offsetStr = offset > 0 ? `+${offset}` : `${offset}`;
      if (currentKey) {
        formattedText = `${currentKey} (${offsetStr} semitonos, orig. ${originalKey || ''})`;
      } else {
        formattedText = `${offsetStr} semitonos`;
      }
    }
    if (notesKeyInput) {
      notesKeyInput.value = formattedText;
    }
  });

  // Helper para insertar HTML en la posición del cursor del editor
  function insertHtmlAtCursor(html) {
    if (!notesRichEditor) return;
    ensureEditMode();
    notesRichEditor.focus();
    const sel = window.getSelection();
    if (sel && sel.getRangeAt && sel.rangeCount) {
      let range = sel.getRangeAt(0);
      // Asegurarse de que el rango esté dentro del editor
      if (!notesRichEditor.contains(range.commonAncestorContainer)) {
        range = document.createRange();
        range.selectNodeContents(notesRichEditor);
        range.collapse(false);
      }
      range.deleteContents();
      const el = document.createElement("div");
      el.innerHTML = html;
      const frag = document.createDocumentFragment();
      let node, lastNode;
      while ((node = el.firstChild)) {
        lastNode = frag.appendChild(node);
      }
      range.insertNode(frag);
      if (lastNode) {
        range = range.cloneRange();
        range.setStartAfter(lastNode);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } else {
      notesRichEditor.innerHTML += html;
    }
  }

  // Helper para actualizar el estado activo de los botones de formato (Negrita, Cursiva, Subrayado)
  function updateToolbarFormatStates() {
    if (!notesRichEditor) return;
    try {
      const isBold = document.queryCommandState("bold");
      const isItalic = document.queryCommandState("italic");
      const isUnderline = document.queryCommandState("underline");

      const btnBold = document.getElementById("btnFmtBold");
      const btnItalic = document.getElementById("btnFmtItalic");
      const btnUnderline = document.getElementById("btnFmtUnderline");

      if (btnBold) btnBold.classList.toggle("active", isBold);
      if (btnItalic) btnItalic.classList.toggle("active", isItalic);
      if (btnUnderline) btnUnderline.classList.toggle("active", isUnderline);
    } catch (e) {
      // El navegador no informa el estado del formato: los botones quedan como están
    }
  }

  // Escuchar cambios de selección en el editor para sincronizar botones B, I, U
  document.addEventListener("selectionchange", () => {
    const activeEl = document.activeElement;
    if (notesRichEditor && (activeEl === notesRichEditor || notesRichEditor.contains(activeEl))) {
      updateToolbarFormatStates();
    }
  });

  notesRichEditor?.addEventListener("keyup", updateToolbarFormatStates);
  notesRichEditor?.addEventListener("mouseup", updateToolbarFormatStates);
  notesRichEditor?.addEventListener("click", updateToolbarFormatStates);

  // 1. Botón: Insertar solo letra (eliminando por completo las líneas y espacios de acordes)
  btnInsertOnlyLyrics?.addEventListener("click", () => {
    const popupTexto = document.getElementById("popupTexto");
    if (!popupTexto || !notesRichEditor) return;

    // Obtener HTML original de la canción
    const rawSource = window.originalPopupLyrics || popupTexto.innerHTML || "";
    
    // Crear contenedor para procesar línea por línea
    const tempContainer = document.createElement("div");
    tempContainer.innerHTML = rawSource.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n").replace(/<\/div>/gi, "\n");
    
    const rawLines = tempContainer.innerHTML.split("\n");
    const cleanLines = [];

    rawLines.forEach(line => {
      const lineDiv = document.createElement("div");
      lineDiv.innerHTML = line;
      // Remover spans de acordes
      lineDiv.querySelectorAll(".acorde, .chord, [class*='acorde']").forEach(el => el.remove());
      const text = (lineDiv.textContent || lineDiv.innerText || "").trim();
      
      if (text.length > 0) {
        cleanLines.push(text);
      } else {
        // Preservar solo saltos de estrofa sin acumular líneas vacías consecutivas
        if (cleanLines.length > 0 && cleanLines[cleanLines.length - 1] !== "") {
          cleanLines.push("");
        }
      }
    });

    // Limpiar saltos vacíos finales
    while (cleanLines.length > 0 && cleanLines[cleanLines.length - 1] === "") {
      cleanLines.pop();
    }

    const lyricsOnly = cleanLines.join("\n");

    if (!lyricsOnly) {
      if (typeof showToast === "function") showToast("No se encontró letra para insertar", "error");
      return;
    }

    const htmlFormatted = `<div class="inserted-song-block lyrics-only-block">${lyricsOnly}</div><br>`;
    insertHtmlAtCursor(htmlFormatted);
    hideAllPopovers();
  });

  // 2. Botón: Insertar letra + acordes completos (manteniendo formato HTML y acordes)
  btnInsertLyricsAndChords?.addEventListener("click", () => {
    const popupTexto = document.getElementById("popupTexto");
    if (!popupTexto || !notesRichEditor) return;

    const lyricsHtml = popupTexto.innerHTML;
    if (!lyricsHtml || !lyricsHtml.trim()) {
      return;
    }

    const htmlFormatted = `<div class="inserted-song-block lyrics-and-chords-block">${lyricsHtml}</div><br>`;
    insertHtmlAtCursor(htmlFormatted);
    hideAllPopovers();
  });

  // Botones de Formato de Texto (Negrita, Cursiva, Subrayado)
  document.getElementById("btnFmtBold")?.addEventListener("click", () => {
    ensureEditMode();
    notesRichEditor?.focus();
    document.execCommand("bold", false, null);
    updateToolbarFormatStates();
  });

  document.getElementById("btnFmtItalic")?.addEventListener("click", () => {
    ensureEditMode();
    notesRichEditor?.focus();
    document.execCommand("italic", false, null);
    updateToolbarFormatStates();
  });

  document.getElementById("btnFmtUnderline")?.addEventListener("click", () => {
    ensureEditMode();
    notesRichEditor?.focus();
    document.execCommand("underline", false, null);
    updateToolbarFormatStates();
  });

  // Prevenir que los clics en la barra de herramientas y popovers roben el foco del editor
  document.querySelectorAll("#songNotesToolbar button, .notes-popovers-container button, .notes-popovers-container label").forEach(btn => {
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
    });
  });

  // Control de tamaño de fuente en píxeles continuo (+2px / -2px)
  function changeNotesFontSize(delta) {
    if (!notesRichEditor) return;
    ensureEditMode();
    notesRichEditor.focus();
    const sel = window.getSelection();

    if (sel && !sel.isCollapsed && notesRichEditor.contains(sel.anchorNode)) {
      let anchorElem = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
      let currentPx = 15;
      if (anchorElem) {
        const comp = window.getComputedStyle(anchorElem).fontSize;
        currentPx = parseFloat(comp) || 15;
      }
      let targetPx = Math.max(10, Math.min(36, Math.round(currentPx + delta)));

      document.execCommand("fontSize", false, "7");
      const fonts = notesRichEditor.querySelectorAll('font[size="7"]');
      fonts.forEach(font => {
        // Eliminar font-size inline interno para que la selección completa crezca o decrezca limpiamente
        font.querySelectorAll('[style*="font-size"]').forEach(child => {
          child.style.fontSize = '';
          if (!child.getAttribute('style')) child.removeAttribute('style');
        });
        const span = document.createElement("span");
        span.style.fontSize = `${targetPx}px`;
        span.innerHTML = font.innerHTML;
        font.parentNode.replaceChild(span, font);
      });
    } else {
      let selRange = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
      let activeNode = selRange ? selRange.startContainer : null;
      let activeElem = activeNode ? (activeNode.nodeType === 1 ? activeNode : activeNode.parentElement) : null;

      if (activeElem && activeElem !== notesRichEditor && notesRichEditor.contains(activeElem)) {
        let currentPx = parseFloat(window.getComputedStyle(activeElem).fontSize) || 15;
        let targetPx = Math.max(10, Math.min(36, Math.round(currentPx + delta)));
        activeElem.style.fontSize = `${targetPx}px`;
      } else {
        let currentPx = parseFloat(window.getComputedStyle(notesRichEditor).fontSize) || 15;
        let targetPx = Math.max(10, Math.min(36, Math.round(currentPx + delta)));
        notesRichEditor.style.fontSize = `${targetPx}px`;
      }
    }
  }

  document.getElementById("btnFmtSizePlus")?.addEventListener("click", () => changeNotesFontSize(2));
  document.getElementById("btnFmtSizeMinus")?.addEventListener("click", () => changeNotesFontSize(-2));

  // Insertar etiquetas de voz ([Todos], [Hombres], [Mujeres], [Solista])
  document.querySelectorAll(".tag-insert-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      ensureEditMode();
      const tag = btn.getAttribute("data-tag");
      const tagClass = btn.classList.contains("tag-todos") ? "tag-todos" :
                       btn.classList.contains("tag-hombres") ? "tag-hombres" :
                       btn.classList.contains("tag-mujeres") ? "tag-mujeres" : "tag-solista";
      if (!tag) return;

      const tagHtml = `&nbsp;<span class="note-voice-tag ${tagClass}">${tag}</span>&nbsp;`;
      insertHtmlAtCursor(tagHtml);
      hideAllPopovers();
    });
  });

  // Guardar cuaderno de notas
  btnSaveNotes?.addEventListener("click", () => {
    const songTitle = window.currentOpenedSongTitle;
    const songAuthor = window.currentOpenedSongAuthor || document.getElementById("popupAutor")?.textContent?.trim() || "";
    if (!songTitle) {
      if (typeof showToast === "function") showToast("No se pudo identificar la canción activa", "error");
      return;
    }
    const key = getSongNotesStorageKey(songTitle, songAuthor);
    if (!key) return;

    const keyVal = notesKeyInput ? notesKeyInput.value : "";
    const richVal = notesRichEditor ? notesRichEditor.innerHTML : "";
    const textVal = notesRichEditor ? notesRichEditor.innerText : "";

    if (!keyVal.trim() && !textVal.trim()) {
      localStorage.removeItem(key);
      if (songAuthor) {
        const legacyKey = "song_notes_" + songTitle.trim().toLowerCase().replace(/\s+/g, "_");
        localStorage.removeItem(legacyKey);
      }
      if (typeof showToast === "function") showToast("Cuaderno de notas vaciado", "info");
    } else {
      const dataToSave = {
        keyNotes: keyVal,
        richNotes: richVal,
        textNotes: textVal,
        updatedAt: Date.now()
      };
      localStorage.setItem(key, JSON.stringify(dataToSave));
      if (typeof showToast === "function") showToast("¡Cuaderno de ensayo guardado!", "success");
    }

    window.initialNotesState = {
      key: keyVal,
      rich: richVal
    };

    checkSongNotesBadge(songTitle, songAuthor);
    closeNotesModal();
  });

  // Limpiar cuaderno de notas
  btnClearNotes?.addEventListener("click", async () => {
    const confirmed = await showConfirmModal({
      title: "¿Limpiar cuaderno de ensayo?",
      message: "¿Estás seguro de que deseas borrar todas las anotaciones de esta canción? Esta acción no se puede deshacer.",
      confirmText: "Sí, limpiar todo",
      cancelText: "Cancelar",
      danger: true,
      icon: "trash-2"
    });
    if (confirmed) {
      if (notesKeyInput) notesKeyInput.value = "";
      if (notesRichEditor) notesRichEditor.innerHTML = "";
      const songTitle = window.currentOpenedSongTitle;
      const songAuthor = window.currentOpenedSongAuthor || document.getElementById("popupAutor")?.textContent?.trim() || "";
      if (songTitle) {
        const key = getSongNotesStorageKey(songTitle, songAuthor);
        if (key) localStorage.removeItem(key);
        if (songAuthor) {
          const legacyKey = "song_notes_" + songTitle.trim().toLowerCase().replace(/\s+/g, "_");
          localStorage.removeItem(legacyKey);
        }
        checkSongNotesBadge(songTitle, songAuthor);
      }
      window.initialNotesState = { key: "", rich: "" };
      if (typeof showToast === "function") showToast("Anotaciones borradas", "info");
    }
  });

  // Event listeners para los botones de navegación lateral (flechas estilo galería con destello)
  const flashNavArrow = (btn) => {
    if (!btn) return;
    btn.classList.add("flash-visible");
    clearTimeout(btn._flashTimer);
    btn._flashTimer = setTimeout(() => {
      btn.classList.remove("flash-visible");
    }, 750);
  };

  // En pantallas táctiles, si la flecha está oculta el primer toque solo la muestra y el segundo cambia de canción
  const handleNavArrowClick = (e, direction) => {
    e.stopPropagation();
    const btn = e.currentTarget;
    const isTouchLayout = window.matchMedia("(max-width: 768px), (pointer: coarse)").matches;
    if (isTouchLayout && btn.classList.contains("hidden-nav")) {
      window.triggerNavArrowsDisplay?.();
      return;
    }
    flashNavArrow(btn);
    window.navigatePopupSong(direction);
  };

  document.getElementById("btnPopupPrevSong")?.addEventListener("click", (e) => handleNavArrowClick(e, -1));

  document.getElementById("btnPopupNextSong")?.addEventListener("click", (e) => handleNavArrowClick(e, 1));

  // Navegación con teclado (Flechas izquierda / derecha)
  document.addEventListener("keydown", (e) => {
    const popup = document.getElementById("popupLetra");
    if (!popup || !popup.classList.contains("active")) return;

    // Bloquear si el modal del cuaderno de ensayo está visible/activo
    const notesModal = document.getElementById("songNotesModal");
    if (notesModal && (notesModal.classList.contains("active") || notesModal.style.display !== "none")) {
      return;
    }

    // Bloquear si el usuario está interactuando con algún campo de texto o editor ejecutable
    if (
      e.target.isContentEditable ||
      e.target.closest("[contenteditable='true']") ||
      e.target.closest("input, textarea, select, .notes-rich-editor")
    ) {
      return;
    }

    if (e.key === "ArrowLeft") {
      e.preventDefault();
      window.navigatePopupSong(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      window.navigatePopupSong(1);
    }
  });

  // Gestos táctiles por BORDE: solo un deslizamiento que empieza en el borde de la pantalla cambia de canción.
  // El centro queda libre para leer y desplazar letras anchas sin cambiar de canción por accidente.
  (function setupPopupSwipe() {
    const popup = document.getElementById("popupLetra");
    if (!popup) return;

    // Ajustes de sensibilidad (se pueden modificar sin tocar la lógica)
    const EDGE_ZONE = 56;          // px desde el borde donde puede empezar el gesto
    const MIN_DISTANCE = 72;       // px hacia adentro para confirmar el cambio
    const FLICK_DISTANCE = 44;     // px mínimos si el movimiento es rápido
    const FLICK_TIME = 300;        // ms máximos para considerarlo un movimiento rápido
    const DIRECTION_RATIO = 1.6;   // cuánto más horizontal que vertical debe ser
    const START_SLOP = 8;          // px de movimiento antes de decidir qué gesto es

    // Elementos donde el gesto no debe iniciarse (las flechas laterales sí forman parte de la zona de borde)
    const IGNORE_SELECTOR = "input, textarea, select, audio, .audio-player, .volume-slider, .seekbar, button:not(.popup-nav-arrow), .settings-fab, .menu-fab, .tool-panel, #popupSongNotesModal, .notes-floating-panel";

    let hint = null;
    let gesture = null;

    function getHint() {
      if (hint) return hint;
      hint = document.createElement("div");
      hint.className = "edge-swipe-hint";
      hint.setAttribute("aria-hidden", "true");
      hint.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>';
      popup.appendChild(hint);
      return hint;
    }

    function showHint(side, progress, ready) {
      const h = getHint();
      if (h.dataset.side !== side) {
        h.dataset.side = side;
        h.querySelector("polyline").setAttribute("points", side === "left" ? "15 18 9 12 15 6" : "9 18 15 12 9 6");
      }
      h.style.setProperty("--p", progress.toFixed(3));
      h.classList.add("is-visible");
      h.classList.toggle("is-ready", !!ready);
    }

    function hideHint() {
      if (!hint) return;
      hint.classList.remove("is-visible", "is-ready");
      hint.style.setProperty("--p", "0");
    }

    function canGo(side) {
      const seq = window.currentSongSequence || [];
      const idx = window.currentSongIndex;
      const next = idx + (side === "right" ? 1 : -1);
      return seq.length > 1 && idx >= 0 && next >= 0 && next < seq.length;
    }

    popup.addEventListener("touchstart", (e) => {
      gesture = null;
      if (e.touches.length !== 1 || !popup.classList.contains("active")) return;

      const notesModal = document.getElementById("popupSongNotesModal");
      if (notesModal && notesModal.classList.contains("active")) return;

      const target = e.target;
      if (target.isContentEditable || (target.closest && target.closest("[contenteditable='true'], " + IGNORE_SELECTOR))) return;

      const touch = e.touches[0];
      let side = null;
      if (touch.clientX <= EDGE_ZONE) side = "left";
      else if (touch.clientX >= window.innerWidth - EDGE_ZONE) side = "right";
      if (!side) return; // el centro nunca cambia de canción

      gesture = { side, x0: touch.clientX, y0: touch.clientY, t0: Date.now(), active: false };
    }, { passive: true });

    popup.addEventListener("touchmove", (e) => {
      if (!gesture) return;
      if (e.touches.length !== 1) {
        gesture = null;
        hideHint();
        return;
      }

      const touch = e.touches[0];
      const dx = touch.clientX - gesture.x0;
      const dy = touch.clientY - gesture.y0;
      const inward = gesture.side === "left" ? dx : -dx;

      if (!gesture.active) {
        if (Math.abs(dx) + Math.abs(dy) < START_SLOP) return;
        // Si empieza vertical, hacia afuera o no hay canción en esa dirección, es una lectura normal
        if (inward <= 0 || Math.abs(dy) > Math.abs(dx) || !canGo(gesture.side)) {
          gesture = null;
          return;
        }
        gesture.active = true;
      } else if (Math.abs(dy) > Math.abs(dx)) {
        // El dedo se volvió vertical: se cancela y la letra se desplaza normalmente
        gesture = null;
        hideHint();
        return;
      }

      if (e.cancelable) e.preventDefault(); // evita que la letra se desplace de lado durante el gesto de borde
      const ready = inward >= MIN_DISTANCE && Math.abs(dx) >= Math.abs(dy) * DIRECTION_RATIO;
      showHint(gesture.side, Math.max(0, Math.min(1, inward / MIN_DISTANCE)), ready);
    }, { passive: false });

    popup.addEventListener("touchend", (e) => {
      if (!gesture) return;
      const g = gesture;
      gesture = null;
      hideHint();
      if (!g.active) return;

      const touch = e.changedTouches && e.changedTouches[0];
      if (!touch) return;
      const dx = touch.clientX - g.x0;
      const dy = touch.clientY - g.y0;
      const inward = g.side === "left" ? dx : -dx;
      const elapsed = Date.now() - g.t0;

      const isHorizontal = Math.abs(dx) >= Math.abs(dy) * DIRECTION_RATIO;
      const isFar = inward >= MIN_DISTANCE;
      const isQuickFlick = inward >= FLICK_DISTANCE && elapsed < FLICK_TIME;

      if (isHorizontal && (isFar || isQuickFlick)) {
        if (navigator.vibrate) {
          try { navigator.vibrate(8); } catch (err) { /* vibración no disponible en este dispositivo */ }
        }
        window.navigatePopupSong(g.side === "right" ? 1 : -1);
      }
    });

    popup.addEventListener("touchcancel", () => {
      gesture = null;
      hideHint();
    });
  })();

  // LISTENER PARA HACER CLIC EN TODA LA TARJETA CANCIÓN (ABRE LA LETRA DIRECTAMENTE)
  document.addEventListener("click", e => {
    const isInteractive = e.target.closest(".add-repertorio, .audio-btn, .remove-button, .drag-handle, .btn-remove-saved-song");
    if (isInteractive) return;

    const songSection = e.target.closest(".song");
    if (songSection) {
      const lyrics = songSection.querySelector(".lyrics-hidden, .lyrics, .lyrics1")?.innerHTML.trim() || "";
      const h2 = songSection.querySelector("h2");
      if (!h2) return;

      let title = "";
      const titleTextEl = h2.querySelector(".song-title-text");
      if (titleTextEl) {
        title = titleTextEl.textContent.trim();
      } else {
        const h2Clone = h2.cloneNode(true);
        h2Clone.querySelectorAll("small, span, div, p, .autor").forEach(el => el.remove());
        title = h2Clone.textContent.trim();
      }

      const autorElement = songSection.querySelector(".autor, small.autor, small");
      let autor = "";
      if (autorElement) {
        autor = autorElement.textContent.trim().replace(/^\(|\)$/g, "").trim();
      }

      const tipo = songSection.dataset.type || "";
      const audio = songSection.dataset.audio || "";
      const youtube = songSection.dataset.youtube || "";
      const tags = songSection.dataset.tags || "";
      const category = songSection.dataset.category || "";

      // Determinar la lista de canciones y la posición actual según el contenedor activo
      let seq = null;
      let songIdx = -1;

      const activeRepContainer = songSection.closest("#repertorio-list");
      if (activeRepContainer) {
        const items = Array.from(activeRepContainer.querySelectorAll(".song"));
        seq = items;
        songIdx = items.indexOf(songSection);
      } else {
        const songsContainer = songSection.closest("#songsContainer");
        if (songsContainer) {
          const items = Array.from(songsContainer.querySelectorAll(".song")).filter(s => {
            return s.offsetWidth > 0 || s.offsetHeight > 0 || getComputedStyle(s).display !== "none";
          });
          seq = items;
          songIdx = items.indexOf(songSection);
        }
      }

      window.abrirLetra(title, lyrics, autor, tipo, audio, tags, seq, songIdx, youtube, category);
    }
  });

  /* ==========================================================================
     12. LÓGICA DE LA SECCIÓN DEDICADA: ÍNDICE GENERAL DE CANTOS (MOCKUP IMAGEN 1 & 2)
     ========================================================================== */
  window._indiceCurrentMode = "ritos"; // 'ritos' | 'alfabetico'
  window._indiceSearchQuery = "";
  window._indiceSelectedLetter = "Todas"; // 'Todas' | 'A' | 'B'...
  window._indiceExpandedGroups = window._indiceExpandedGroups || new Set();
  let _indiceEventsBound = false;

  const categoryDetails = {
    "Entrada": {
      name: "Entrada",
      subtitle: "Cantos para iniciar la celebración",
      image: "Principal/Categorias/Entrada.jpg",
      order: 1
    },
    "Penitencial": {
      name: "Penitencial",
      subtitle: "Cantos para el momento de la reconciliación",
      image: "Principal/Categorias/Penitencial.jpg",
      order: 2
    },
    "Gloria": {
      name: "Gloria",
      subtitle: "Cantos de alabanza y gozo a la Trinidad",
      image: "Principal/Categorias/Gloria.jpg",
      order: 3
    },
    "Aclamacion": {
      name: "Aclamación",
      subtitle: "Cantos de proclamación evangélica",
      image: "Principal/Categorias/Aclamación.jpg",
      order: 4
    },
    "Ofertorio": {
      name: "Ofertorio",
      subtitle: "Cantos para la presentación de los dones",
      image: "Principal/Categorias/Ofertorio.jpg",
      order: 5
    },
    "Santo": {
      name: "Santo",
      subtitle: "Cantos para la plegaria eucarística",
      image: "Principal/Categorias/Santo.jpg",
      order: 6
    },
    "PadreNuestro": {
      name: "Padre Nuestro",
      subtitle: "Oración de los hijos de Dios",
      image: "Principal/Categorias/PadreNuestro.jpg",
      order: 7
    },
    "Cordero": {
      name: "Cordero de Dios",
      subtitle: "Súplica de paz y perdón",
      image: "Principal/Categorias/Cordero.jpg",
      order: 8
    },
    "Comunion": {
      name: "Comunión",
      subtitle: "Cantos para la fracción del pan y eucaristía",
      image: "Principal/Categorias/Comunion.jpg",
      order: 9
    },
    "AdoracionMeditacion": {
      name: "Meditación y Adoración",
      subtitle: "Intimidad, adoración y contemplación",
      image: "Principal/Categorias/Adoracion.jpg",
      order: 10
    },
    "EnvioSalida": {
      name: "Salida y Envío",
      subtitle: "Cantos para finalizar la celebración",
      image: "Principal/Categorias/Salida.jpg",
      order: 11
    },
    "Marianos": {
      name: "Cantos Marianos",
      subtitle: "En honor a la Santísima Virgen María",
      image: "Principal/Categorias/Marianos.jpg",
      order: 12
    },
    "Salesianos": {
      name: "Cantos Salesianos",
      subtitle: "Espiritualidad juvenil y San Juan Bosco",
      image: "Principal/Categorias/Salesianos.jpg",
      order: 13
    },
    "Cuaresma": {
      name: "Cuaresma",
      subtitle: "Conversión y camino hacia la Pascua",
      image: "Principal/Categorias/Cuaresma.jpg",
      order: 14
    },
    "Pascua": {
      name: "Pascua",
      subtitle: "Cantos de júbilo y resurrección",
      image: "Principal/Categorias/Pascua.jpg",
      order: 15
    },
    "EspirituSanto": {
      name: "Espíritu Santo",
      subtitle: "Invocaciones y alabanzas al Paráclito",
      image: "Principal/Categorias/EspirituSanto.jpg",
      order: 16
    },
    "Adviento": {
      name: "Adviento y Navidad",
      subtitle: "Tiempo de espera y celebración del Salvador",
      image: "Principal/Categorias/Navidad.jpg",
      order: 17
    },
    "HimnosSalmos": {
      name: "Himnos y Salmos",
      subtitle: "Salmos responsoriales e himnos litúrgicos",
      image: "Principal/Categorias/Salmos.jpg",
      order: 18
    },
    "Contemporaneo": {
      name: "Música Contemporánea",
      subtitle: "Alabanza y adoración contemporánea",
      image: "Principal/Categorias/Contemporanea.jpg",
      order: 19
    }
  };

  window.toggleIndiceAccordion = function(groupKey) {
    const card = document.getElementById(`indice-group-${groupKey}`);
    if (!card) return;
    const isCurrentlyOpen = card.classList.contains("open");
    if (isCurrentlyOpen) {
      card.classList.remove("open");
      window._indiceExpandedGroups.delete(groupKey);
    } else {
      card.classList.add("open");
      window._indiceExpandedGroups.add(groupKey);
    }
  };

  window.seleccionarLetraIndice = function(letra) {
    window._indiceSelectedLetter = letra;
    window.renderizarSeccionIndice();
  };

  window.renderizarSeccionIndice = function() {
    const container = document.getElementById("indiceListContainer");
    if (!container) return;

    // Obtener catálogo unificado de canciones con múltiples capas de respaldo
    let songsData = [];
    let sourceSongs = [];
    if (typeof allSongs !== "undefined" && Array.isArray(allSongs) && allSongs.length > 0) {
      sourceSongs = allSongs;
    } else if (Array.isArray(window.allSongs) && window.allSongs.length > 0) {
      sourceSongs = window.allSongs;
    } else {
      sourceSongs = Array.from(document.querySelectorAll("#songsContainer .song"));
    }

    if (sourceSongs.length > 0) {
      songsData = sourceSongs.map(s => {
        const info = (typeof window.getSongInfo === "function") ? window.getSongInfo(s) : { title: "", author: "", id: "" };
        return {
          id: s.dataset?.id || info.id || "",
          title: info.title || s.querySelector?.(".song-row-title, h3, h2")?.textContent?.trim() || "",
          author: (info.author || "").trim(),
          category: s.dataset?.category || info.category || "Otros",
          audio: s.dataset?.audio || info.audio || "",
          youtube: s.dataset?.youtube || info.youtube || "",
          tags: s.dataset?.tags || info.tags || ""
        };
      }).filter(s => !!s.title);
    }

    // Si aún está vacío, intentar catálogo raw o respaldo en localStorage
    if (songsData.length === 0) {
      let catalogSource = (Array.isArray(window.rawCatalogSongs) && window.rawCatalogSongs.length > 0) 
        ? window.rawCatalogSongs 
        : null;

      if (!catalogSource) {
        try {
          const cached = JSON.parse(localStorage.getItem("voxdei_cached_songs_catalog") || "[]");
          if (Array.isArray(cached) && cached.length > 0) {
            catalogSource = cached;
            window.rawCatalogSongs = cached;
          }
        } catch (e) {
          // Copia local ilegible: se intenta con la descarga normal
        }
      }

      if (Array.isArray(catalogSource) && catalogSource.length > 0) {
        songsData = catalogSource.map(s => ({
          id: s.id || "",
          title: s.title || "",
          author: (s.author || "").trim(),
          category: s.category || "Otros",
          audio: s.audio || "",
          youtube: s.youtube || "",
          tags: s.tags || ""
        })).filter(s => !!s.title);
      } else {
        fetchCatalogOnce()
          .then(cat => {
            if (Array.isArray(cat) && cat.length > 0) {
              window.rawCatalogSongs = cat;
              persistCatalogCache(cat);
              window.renderizarSeccionIndice();
            }
          })
          .catch((err) => {
            console.warn("No se pudo cargar el catálogo para el índice:", err);
          });
      }
    }

    // Actualizar badge del total general en el Hero (Mockup Image 2)
    const heroTotalEl = document.getElementById("indiceHeroCount");
    if (heroTotalEl) {
      heroTotalEl.textContent = String(songsData.length || 155);
    }

    // Vincular eventos una sola vez
    if (!_indiceEventsBound) {
      _indiceEventsBound = true;
      const searchInput = document.getElementById("searchIndiceInput");
      const clearBtn = document.getElementById("btnClearSearchIndiceInput");

      searchInput?.addEventListener("input", (e) => {
        window._indiceSearchQuery = e.target.value.trim().toLowerCase();
        if (clearBtn) clearBtn.style.display = window._indiceSearchQuery ? "inline-flex" : "none";
        window.renderizarSeccionIndice();
      });

      clearBtn?.addEventListener("click", () => {
        if (searchInput) searchInput.value = "";
        window._indiceSearchQuery = "";
        clearBtn.style.display = "none";
        window.renderizarSeccionIndice();
        searchInput?.focus();
      });

      document.querySelectorAll(".indice-mode-btn").forEach(btn => {
        btn.addEventListener("click", () => {
          const mode = btn.dataset.mode;
          if (mode) {
            window._indiceCurrentMode = mode;
            window._indiceSelectedLetter = "Todas";
            window._indiceExpandedGroups = new Set();
            window.renderizarSeccionIndice();
          }
        });
      });
    }

    // Actualizar botones de modo activo
    document.querySelectorAll(".indice-mode-btn").forEach(btn => {
      const isActive = btn.dataset.mode === window._indiceCurrentMode;
      btn.classList.toggle("active", isActive);
      btn.setAttribute("aria-selected", isActive ? "true" : "false");
    });

    // Control de visibilidad del riel de letras (Solo en modo alfabético)
    const subControls = document.getElementById("indiceSubControls");
    const letterRail = document.getElementById("indiceLetterRail");

    if (window._indiceCurrentMode === "alfabetico") {
      if (subControls) subControls.style.display = "block";
    } else {
      if (subControls) subControls.style.display = "none";
    }

    // Filtrar canciones
    let filtered = songsData;

    // Filtro por búsqueda en tiempo real
    if (window._indiceSearchQuery) {
      const q = window._indiceSearchQuery.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      filtered = filtered.filter(s => {
        const tNorm = (s.title || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        const aNorm = (s.author || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        const cNorm = (s.category || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        return tNorm.includes(q) || aNorm.includes(q) || cNorm.includes(q);
      });
    }

    // Filtro si es multimedia
    if (window._indiceCurrentMode === "multimedia") {
      filtered = filtered.filter(s => !!(s.audio || s.youtube));
    }

    // Si no hay resultados
    if (filtered.length === 0) {
      container.innerHTML = `
        <div class="indice-empty-state">
          <svg class="indice-empty-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
          <div class="indice-empty-title">No se encontraron cantos</div>
          <p>No hay canciones que coincidan con "${window._indiceSearchQuery || 'el criterio seleccionado'}".</p>
        </div>
      `;
      if (letterRail) letterRail.innerHTML = "";
      return;
    }

    // Helper único y reutilizable para renderizar filas de canciones (tanto en alfabético como en ritos)
    const renderSongRowsHtml = (songsList) => {
      return songsList.map((song, sIdx) => {
        const safeTitle = (song.title || "").replace(/'/g, "\\'").replace(/"/g, '&quot;');
        const safeAuthor = (song.author || "").replace(/'/g, "\\'").replace(/"/g, '&quot;');
        const safeId = (song.id || "").replace(/'/g, "\\'").replace(/"/g, '&quot;');
        const hasAudio = !!song.audio;
        const hasYoutube = !!song.youtube;
        const trackNum = String(sIdx + 1).padStart(2, '0');

        return `
          <li class="indice-song-row" onclick="window.irACancion('${safeTitle}', '${safeAuthor}', '${safeId}'); return false;" role="button" tabindex="0" title="Ver canto">
            <div class="indice-song-left">
              <span class="indice-song-track-num">${trackNum}</span>
              <div class="indice-song-text">
                <div class="indice-song-title">${song.title}</div>
                ${song.author ? `<div class="indice-song-author">${song.author}</div>` : ''}
              </div>
            </div>
            <div class="indice-song-right">
              <div class="indice-media-icons">
                ${hasYoutube ? `<svg class="indice-media-icon-video" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" title="Video disponible"><polygon points="23 7 16 12 23 17 23 7"></polygon><rect x="1" y="5" width="15" height="14" rx="2" ry="2"></rect></svg>` : ''}
                ${hasAudio ? `<svg class="indice-media-icon-audio" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" title="Audio disponible"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>` : ''}
              </div>
              <span class="indice-btn-ver">Ver</span>
              <svg class="indice-row-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"></polyline></svg>
            </div>
          </li>
        `;
      }).join("");
    };

    // Agrupar según el modo seleccionado
    let groups = []; // [{ key, title, subtitle, icon, tint, count, songs: [] }]

    if (window._indiceCurrentMode === "ritos") {
      const catMap = {};
      filtered.forEach(s => {
        const catKey = typeof window.getCategoryCollectionName === "function" 
          ? window.getCategoryCollectionName(s.category) 
          : (s.category || "Entrada");
        if (!catMap[catKey]) catMap[catKey] = [];
        catMap[catKey].push(s);
      });

      const sortedCatKeys = Object.keys(catMap).sort((a, b) => {
        const orderA = categoryDetails[a]?.order || 99;
        const orderB = categoryDetails[b]?.order || 99;
        return orderA - orderB;
      });

      groups = sortedCatKeys.map(catKey => {
        const cfg = categoryDetails[catKey] || {
          name: window.getCategoryDisplayName ? window.getCategoryDisplayName(catKey) : catKey,
          subtitle: `Cantos litúrgicos de ${catKey}`,
          image: `Principal/Categorias/${catKey}.jpg`,
          order: 99
        };
        const songsInCat = catMap[catKey].sort((a, b) => (typeof window.compareSongsSmart === "function" ? window.compareSongsSmart(a, b) : a.title.localeCompare(b.title, 'es', { sensitivity: 'base' })));
        return {
          key: catKey,
          title: cfg.name,
          subtitle: cfg.subtitle,
          image: cfg.image || `Principal/Categorias/${catKey}.jpg`,
          count: songsInCat.length,
          songs: songsInCat
        };
      });

    } else if (window._indiceCurrentMode === "alfabetico") {
      const sortedSongs = [...filtered].sort((a, b) => (typeof window.compareSongsSmart === "function" ? window.compareSongsSmart(a, b) : a.title.localeCompare(b.title, 'es', { sensitivity: 'base' })));

      // Determinar letras disponibles
      const letterMap = {};
      sortedSongs.forEach(s => {
        let firstChar = (s.title.trim()[0] || "#").toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        if (!/^[A-Z]$/.test(firstChar)) firstChar = "#";
        if (!letterMap[firstChar]) letterMap[firstChar] = [];
        letterMap[firstChar].push(s);
      });

      const letterKeys = Object.keys(letterMap).sort((a, b) => {
        if (a === "#") return 1;
        if (b === "#") return -1;
        return a.localeCompare(b);
      });

      // Renderizar riel de letras compacto con "Todas" y las letras A-Z
      if (letterRail) {
        const allBtnHtml = `<button type="button" class="indice-letter-pill ${window._indiceSelectedLetter === 'Todas' ? 'active' : ''}" onclick="window.seleccionarLetraIndice('Todas')">Todas</button>`;
        const letterBtnsHtml = letterKeys.map(k => `
          <button type="button" class="indice-letter-pill ${window._indiceSelectedLetter === k ? 'active' : ''}" onclick="window.seleccionarLetraIndice('${k}')">${k}</button>
        `).join("");
        letterRail.innerHTML = allBtnHtml + letterBtnsHtml;
      }

      // Filtrar directamente canciones según selección (Todas o una letra específica)
      let displaySongs = sortedSongs;
      if (window._indiceSelectedLetter && window._indiceSelectedLetter !== "Todas") {
        displaySongs = sortedSongs.filter(s => {
          let firstChar = (s.title.trim()[0] || "#").toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
          if (!/^[A-Z]$/.test(firstChar)) firstChar = "#";
          return firstChar === window._indiceSelectedLetter;
        });
      }

      if (displaySongs.length === 0) {
        container.innerHTML = `
          <div class="indice-empty-state">
            <div class="indice-empty-title">Sin resultados</div>
            <p>No se encontraron canciones que inicien con la letra "${window._indiceSelectedLetter}".</p>
          </div>
        `;
        return;
      }

      // Renderizar directamente el listado continuo (SIN acordeón y sin cabecera de letra)
      container.innerHTML = `
        <div class="indice-direct-card">
          <ul class="indice-direct-songs-list">
            ${renderSongRowsHtml(displaySongs)}
          </ul>
        </div>
      `;

      if (window.lucide && typeof window.lucide.createIcons === "function") {
        window.lucide.createIcons();
      }
      return;

    } else if (window._indiceCurrentMode === "multimedia") {
      const sortedSongs = [...filtered].sort((a, b) => (typeof window.compareSongsSmart === "function" ? window.compareSongsSmart(a, b) : a.title.localeCompare(b.title, 'es', { sensitivity: 'base' })));
      groups = [{
        key: "multimedia-all",
        title: "Cantos con Audio o Video",
        subtitle: "Directorio completo con grabaciones de audio o videos de YouTube",
        letter: "▶",
        count: sortedSongs.length,
        songs: sortedSongs
      }];
    }

    // Renderizar tarjetas de grupos acordeón (Modo Ritos Litúrgicos)
    // Todas las categorías cerradas por defecto; ninguna se abre automáticamente
    container.innerHTML = groups.map((grp) => {
      let isOpen = false;
      if (window._indiceSearchQuery) {
        isOpen = true;
      } else {
        isOpen = window._indiceExpandedGroups.has(grp.key);
      }

      const songsHtml = renderSongRowsHtml(grp.songs);

      return `
        <div class="indice-group-card ${isOpen ? 'open' : ''}" id="indice-group-${grp.key}">
          <div class="indice-group-header" onclick="window.toggleIndiceAccordion('${grp.key}')" role="button" tabindex="0" title="Desplegar / Ocultar cantos">
            <div class="indice-group-left">
              ${grp.image ? `
                <div class="indice-group-img-box" style="width: 46px; min-width: 46px; max-width: 46px; height: 46px; min-height: 46px; max-height: 46px; border-radius: 12px; overflow: hidden; flex-shrink: 0;">
                  <img src="${grp.image}" alt="${grp.title}" class="indice-group-cat-img" width="46" height="46" style="width: 46px; min-width: 46px; max-width: 46px; height: 46px; min-height: 46px; max-height: 46px; object-fit: cover; border-radius: 12px; display: block;" loading="lazy">
                </div>
              ` : `
                <div class="indice-group-letter-badge">${grp.letter || '#'}</div>
              `}
              <div class="indice-group-text">
                <h3 class="indice-group-title">${grp.title}</h3>
                ${grp.subtitle ? `<p class="indice-group-subtitle">${grp.subtitle}</p>` : ''}
              </div>
            </div>
            <div class="indice-group-meta">
              <span class="indice-group-count">${grp.count} ${grp.count === 1 ? 'canto' : 'cantos'}</span>
              <svg class="indice-group-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"></polyline></svg>
            </div>
          </div>
          <ul class="indice-songs-list">
            ${songsHtml}
          </ul>
        </div>
      `;
    }).join("");

    if (window.lucide && typeof window.lucide.createIcons === "function") {
      window.lucide.createIcons();
    }
  };

  // Mantener compatibilidad con llamadas anteriores a abrirIndice
  window.abrirIndice = function(categoria) {
    if (typeof switchView === "function") {
      switchView("indice");
    }
    if (categoria && categoria !== "todos") {
      window._indiceCurrentMode = "ritos";
      window._indiceSearchQuery = "";
      const searchInput = document.getElementById("searchIndiceInput");
      if (searchInput) searchInput.value = "";
      window.renderizarSeccionIndice();
      setTimeout(() => {
        const catElem = document.getElementById(`indice-group-${categoria}`);
        if (catElem) {
          catElem.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }, 100);
    } else {
      window.renderizarSeccionIndice();
    }
  };

  window.cerrarIndice = function() {
    const popup = document.getElementById("popupIndice");
    if (popup) popup.classList.remove("active");
  };

  window.irACancion = (titulo, autor = "", songId = "") => {
    const normT = (titulo || "").toLowerCase().trim();
    const normA = (autor || "").toLowerCase().trim();
    const song = allSongs.find(s => {
      if (songId && s.dataset.id && s.dataset.id === songId) return true;
      const info = window.getSongInfo(s);
      const st = info.title.toLowerCase().trim();
      const sa = (info.author || "").toLowerCase().trim();
      if (normA && sa) {
        return st === normT && sa === normA;
      }
      return st === normT;
    });
 
    if (song) {
      const targetCategory = song.dataset.category;
      
      // Cerrar primero el índice y cambiar a vista Inicio
      window.cerrarIndice();
      if (typeof window.switchView === "function") {
        window.switchView("home");
      }
 
      // Cambiar a la categoría de la canción para garantizar visualización inmediata
      if (targetCategory) {
        const catBtn = Array.from(document.querySelectorAll(".category-btn")).find(btn => 
          btn.dataset.category?.toLowerCase() === targetCategory.toLowerCase()
        );
        if (catBtn) {
          catBtn.click();
        } else {
          if (viewHome && viewHome.style.display === "none") switchView("home");
          filterByCategory(targetCategory.toLowerCase());
          document.querySelectorAll(".category-btn").forEach(btn => {
            if (btn.dataset.category?.toLowerCase() === targetCategory.toLowerCase()) {
              btn.classList.add("active");
              if (typeof centerCategoryButton === "function") centerCategoryButton(btn);
            } else {
              btn.classList.remove("active");
            }
          });
        }
      } else {
        const todosBtn = Array.from(document.querySelectorAll(".category-btn")).find(btn => 
          btn.dataset.category?.toLowerCase() === "todos"
        );
        if (todosBtn) {
          todosBtn.click();
        } else {
          if (viewHome && viewHome.style.display === "none") switchView("home");
          filterByCategory("todos");
        }
      }
 
      // Desplazarse suavemente y resaltar el canto en el contenedor principal
      // Esperar a que la transición y carga de canciones se complete
      setTimeout(() => {
        const songsInContainer = Array.from(document.querySelectorAll("#songsContainer .song"));
        const targetSongElement = songsInContainer.find(s => {
          if (songId && s.dataset.id && s.dataset.id === songId) return true;
          const info = window.getSongInfo(s);
          const st = info.title.toLowerCase().trim();
          const sa = (info.author || "").toLowerCase().trim();
          if (normA && sa) {
            return st === normT && sa === normA;
          }
          return st === normT;
        });
 
        if (targetSongElement) {
          targetSongElement.scrollIntoView({ behavior: "smooth", block: "center" });
          
          // Aplicar efecto de pulso / brillo para que sea muy fácil de identificar
          targetSongElement.classList.add("highlight-pulse");
          
          setTimeout(() => {
            targetSongElement.classList.remove("highlight-pulse");
          }, 3000);

          // Abrir directamente la letra para máxima comodidad
          const letraContent = targetSongElement.querySelector(".letra-content, .letra, pre")?.innerHTML || "";
          if (letraContent && typeof window.abrirLetra === "function") {
            const info = window.getSongInfo(targetSongElement);
            window.abrirLetra(
              info.title || titulo,
              letraContent,
              info.author || autor,
              targetSongElement.dataset.type || "",
              targetSongElement.dataset.audio || "",
              targetSongElement.dataset.tags || "",
              null,
              -1,
              targetSongElement.dataset.youtube || "",
              targetSongElement.dataset.category || ""
            );
          }
        }
      }, 350);
    }
  };

  document.addEventListener("click", e => {
    const isCerrarBtn = e.target?.matches?.(".popup-cerrar") || e.target?.closest?.(".popup-cerrar");
    const isOverlayBg = e.target?.classList?.contains?.("popup-overlay");
    
    if (isCerrarBtn || isOverlayBg) {
      const closestOverlay = e.target.closest(".popup-overlay");
      if (closestOverlay) {
        if (closestOverlay.id === "popupLetra") {
          window.cerrarLetra();
        } else if (closestOverlay.id === "popupIndice") {
          window.cerrarIndice();
        } else if (closestOverlay.id === "popupGuardarRepertorio" && window.cerrarGuardarRepertorio) {
          window.cerrarGuardarRepertorio();
        } else if (closestOverlay.id === "popupVerRepertorio" && window.cerrarVerRepertorio) {
          window.cerrarVerRepertorio();
        }
      }
    }
  });

  // Inicializar iconos de Lucide
  if (window.lucide) {
    window.lucide.createIcons();
  }

  /* =========================================
     LÓGICA DE FEEDBACK (Sugerencias/Correcciones)
  ========================================= */
  const feedbackContainer = document.getElementById("feedbackContainer");
  const feedbackToggle = document.getElementById("feedbackToggle");
  const feedbackFab = document.getElementById("feedbackFab");
  const feedbackModal = document.getElementById("feedbackModal");
  const closeFeedback = document.getElementById("closeFeedback");
  const feedbackForm = document.getElementById("feedbackForm");
  const fbType = document.getElementById("fbType");
  const fbSongGroup = document.getElementById("fbSongGroup");
  const fbSongInput = document.getElementById("fbSong");

  let feedbackTimer = null;

  function startFeedbackTimer() {
    clearTimeout(feedbackTimer);
    if (!feedbackContainer) return;
    feedbackTimer = setTimeout(() => {
      if (feedbackContainer && !feedbackContainer.classList.contains("collapsed")) {
        feedbackContainer.classList.add("collapsed");
        if (feedbackToggle) feedbackToggle.innerHTML = `<i data-lucide="chevron-left"></i>`;
        if (window.lucide) window.lucide.createIcons();
      }
    }, 10000); // 10 segundos
  }

  // Iniciar temporizador al cargar solo si el contenedor existe
  if (feedbackContainer) {
    startFeedbackTimer();
  }

  feedbackToggle?.addEventListener("click", () => {
    if (!feedbackContainer) return;
    const isCollapsed = feedbackContainer.classList.toggle("collapsed");
    feedbackToggle.innerHTML = isCollapsed ? 
      `<i data-lucide="chevron-left"></i>` : 
      `<i data-lucide="chevron-right"></i>`;
    if (window.lucide) window.lucide.createIcons();

    if (!isCollapsed) {
      startFeedbackTimer(); // Si se abre, reiniciar el temporizador
    } else {
      clearTimeout(feedbackTimer); // Si se cierra manualmente, quitar temporizador
    }
  });

  feedbackFab?.addEventListener("click", () => {
    feedbackModal?.classList.add("active");
    // Si hay una canción abierta, auto-completar el nombre
    const currentSongTitle = document.getElementById("popupTitulo")?.textContent;
    const isPopupVisible = document.getElementById("popupLetra")?.classList.contains("active");
    
    if (isPopupVisible && currentSongTitle) {
      if (fbType) fbType.value = "Corrección";
      if (fbSongGroup) fbSongGroup.style.display = "block";
      if (fbSongInput) fbSongInput.value = currentSongTitle;
    } else {
      if (fbType) fbType.value = "Sugerencia";
      if (fbSongGroup) fbSongGroup.style.display = "none";
      if (fbSongInput) fbSongInput.value = "";
    }
  });

  closeFeedback?.addEventListener("click", () => {
    feedbackModal?.classList.remove("active");
  });

  feedbackModal?.addEventListener("click", (e) => {
    if (e.target === feedbackModal) {
      feedbackModal?.classList.remove("active");
    }
  });

  fbType?.addEventListener("change", () => {
    if (fbSongGroup && fbType) fbSongGroup.style.display = fbType.value === "Corrección" ? "block" : "none";
  });

  // El formulario ahora se envía de forma natural a Formspree
  // No necesitamos el preventDefault ni el fetch complejo que causaba errores
  feedbackForm?.addEventListener("submit", () => {
    // Solo cerramos el modal después de un pequeño retraso para que el navegador inicie el envío
    setTimeout(() => {
      feedbackModal?.classList.remove("active");
    }, 100);
  });

})();

// Asegurar que los iconos se creen al final de la carga
if (window.lucide) window.lucide.createIcons();

/* ==========================================================================
   PWA & FUNCIONALIDAD 100% SIN INTERNET (OFFLINE CAPABILITIES)
   ========================================================================== */
(function initPWAOfflineSystem() {
  // 1. Registro de Service Worker para caché offline
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' })
        .then(reg => {
          reg.update().catch((err) => {
            console.warn("[PWA] No se pudo buscar una versión nueva del sitio:", err);
          });
          console.log('[PWA] Service Worker registrado para funcionamiento sin internet:', reg.scope);
        })
        .catch((err) => {
          console.warn("[PWA] No se pudo registrar el Service Worker:", err);
        });
    });
  }

  // 2. Sistema de Instalación en la pantalla de inicio (PWA Install Prompt)
  let deferredPrompt = null;
  const btnInstallPwa = document.getElementById('btnInstallPwa');
  const iosGuideModal = document.getElementById('iosInstallGuideModal');
  const btnCloseIosGuide = document.getElementById('btnCloseIosGuide');
  const btnUnderstandIosGuide = document.getElementById('btnUnderstandIosGuide');

  // Detectar si ya está en modo instalado standalone
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

  // Detectar dispositivos iOS (Safari en iPhone / iPad)
  const isIOS = /iphone|ipad|ipod/.test(window.navigator.userAgent.toLowerCase());

  if (!isStandalone) {
    if (isIOS) {
      // En iOS Safari no hay beforeinstallprompt, mostrar el botón guiado
      if (btnInstallPwa) btnInstallPwa.style.display = 'flex';
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredPrompt = e;
      if (btnInstallPwa) {
        btnInstallPwa.style.display = 'flex';
      }
    });

    window.addEventListener('appinstalled', () => {
      deferredPrompt = null;
      if (btnInstallPwa) {
        btnInstallPwa.style.display = 'none';
      }
      console.log('[PWA] Aplicación instalada exitosamente en el dispositivo.');
    });
  }

  btnInstallPwa?.addEventListener('click', async () => {
    // Si es dispositivo iOS, mostrar la guía paso a paso
    if (isIOS) {
      if (iosGuideModal) iosGuideModal.style.display = 'flex';
      return;
    }

    if (!deferredPrompt) {
      // Si no hay evento diferido (por ejemplo navegador de escritorio o Edge), sugerir agregar a inicio
      if (iosGuideModal) iosGuideModal.style.display = 'flex';
      return;
    }

    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') {
      if (btnInstallPwa) btnInstallPwa.style.display = 'none';
    }
    deferredPrompt = null;
  });

  btnCloseIosGuide?.addEventListener('click', () => {
    if (iosGuideModal) iosGuideModal.style.display = 'none';
  });

  btnUnderstandIosGuide?.addEventListener('click', () => {
    if (iosGuideModal) iosGuideModal.style.display = 'none';
  });
})();
