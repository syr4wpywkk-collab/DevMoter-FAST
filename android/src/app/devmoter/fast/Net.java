package app.devmoter.fast;

import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Handler;
import android.os.Looper;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ConnectException;
import java.net.HttpCookie;
import java.net.NoRouteToHostException;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLException;
import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

/** Networking, credentials and on-device cache for paired DevMoter PCs (port of the iOS Connection/NativeStore). */
final class Net {
    private Net() { }

    static final ExecutorService IO = Executors.newCachedThreadPool();
    static final Handler MAIN = new Handler(Looper.getMainLooper());

    static String validatedOrigin(String value) {
        try {
            if (value == null) return null;
            URI u = new URI(value.trim());
            if (!"https".equalsIgnoreCase(u.getScheme()) || u.getHost() == null || u.getHost().isEmpty() ||
                u.getRawUserInfo() != null || u.getRawQuery() != null || u.getRawFragment() != null ||
                u.getPort() == 0 || u.getPort() > 65535 ||
                !(u.getRawPath() == null || u.getRawPath().isEmpty() || "/".equals(u.getRawPath()))) return null;
            int port = u.getPort() == 443 ? -1 : u.getPort();
            return new URI("https", null, u.getHost().toLowerCase(Locale.ROOT), port, null, null, null).toASCIIString();
        } catch (Exception e) { return null; }
    }

    static String pathSegment(String value) {
        try { return URLEncoder.encode(value, "UTF-8").replace("+", "%20"); } catch (Exception e) { return value; }
    }

    static String query(String value) {
        try { return URLEncoder.encode(value, "UTF-8").replace("+", "%20"); } catch (Exception e) { return value; }
    }

    // MARK: Profiles

    static final class Profile {
        final String id, name, origin;
        Profile(String id, String name, String origin) { this.id = id; this.name = name; this.origin = origin; }
        String host() { try { return new URI(origin).getHost(); } catch (Exception e) { return name; } }
    }

    /** A host-login QR printed by `devmoter connect`: https://<origin>/pair.html#devmoter-connect=<token> */
    static final class PairingLink {
        private static final Pattern FRAGMENT = Pattern.compile("devmoter-connect=[A-Za-z0-9_-]{43}");
        final String origin, token;
        final long expiresAt;
        PairingLink(String origin, String token) {
            this.origin = origin; this.token = token; expiresAt = System.currentTimeMillis() + 300_000L;
        }
        static PairingLink parse(String input) {
            try {
                if (input == null) return null;
                String raw = input.trim();
                if (raw.getBytes(StandardCharsets.UTF_8).length > 1024) return null;
                URI u = new URI(raw);
                String fragment = u.getRawFragment();
                if (fragment == null || !FRAGMENT.matcher(fragment).matches() || !"/pair.html".equals(u.getRawPath()) ||
                    u.getRawQuery() != null) return null;
                String root = raw.substring(0, raw.indexOf('#'));
                if (!root.endsWith("/pair.html")) return null;
                String origin = validatedOrigin(root.substring(0, root.length() - "/pair.html".length()));
                return origin == null ? null : new PairingLink(origin, fragment.substring("devmoter-connect=".length()));
            } catch (Exception e) { return null; }
        }
    }

    static final class Profiles {
        private static final String KEY = "connectionProfiles";
        static List<Profile> load(Context context) {
            List<Profile> list = new ArrayList<>();
            try {
                JSONArray array = new JSONArray(prefs(context).getString(KEY, "[]"));
                for (int i = 0; i < array.length(); i++) {
                    JSONObject o = array.getJSONObject(i);
                    String origin = validatedOrigin(o.optString("origin"));
                    if (origin != null) list.add(new Profile(o.getString("id"), o.optString("name", origin), origin));
                }
            } catch (Exception ignored) { }
            return list;
        }
        static Profile find(Context context, String id) {
            for (Profile p : load(context)) if (p.id.equals(id)) return p;
            return null;
        }
        static Profile upsert(Context context, String origin) {
            List<Profile> list = load(context);
            for (Profile p : list) if (p.origin.equals(origin)) return p;
            String host;
            try { host = new URI(origin).getHost(); } catch (Exception e) { host = "DevMoter"; }
            Profile profile = new Profile(UUID.randomUUID().toString(), host, origin);
            list.add(profile);
            save(context, list);
            return profile;
        }
        static void remove(Context context, String id) {
            List<Profile> list = load(context);
            for (Iterator<Profile> it = list.iterator(); it.hasNext();) if (it.next().id.equals(id)) it.remove();
            save(context, list);
            CookieVault.clear(context, id);
            Cache.get(context).clear(id);
            prefs(context).edit().remove("watch." + id).apply();
        }
        private static void save(Context context, List<Profile> list) {
            JSONArray array = new JSONArray();
            try {
                for (Profile p : list) array.put(new JSONObject().put("id", p.id).put("name", p.name).put("origin", p.origin));
            } catch (Exception ignored) { }
            prefs(context).edit().putString(KEY, array.toString()).apply();
        }
    }

    static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences("devmoter", Context.MODE_PRIVATE);
    }

    // MARK: Cookie vault (Android Keystore AES-GCM, device-bound, never backed up)

    static final class StoredCookie {
        final String name, value, domain, path;
        final long expires; // epoch ms, 0 = session
        StoredCookie(String name, String value, String domain, String path, long expires) {
            this.name = name; this.value = value; this.domain = domain; this.path = path; this.expires = expires;
        }
        boolean expired() { return expires > 0 && expires < System.currentTimeMillis(); }
        boolean matches(URL url) {
            String host = url.getHost().toLowerCase(Locale.ROOT);
            String d = domain.toLowerCase(Locale.ROOT);
            while (d.startsWith(".")) d = d.substring(1);
            String p = url.getPath().isEmpty() ? "/" : url.getPath();
            return (host.equals(d) || host.endsWith("." + d)) && p.startsWith(path);
        }
    }

    static final class CookieVault {
        private static final String ALIAS = "devmoter.cookie-vault";
        private static final String PREFS = "devmoter.vault";

        private static SecretKey key() throws Exception {
            KeyStore store = KeyStore.getInstance("AndroidKeyStore");
            store.load(null);
            if (store.containsAlias(ALIAS)) return ((KeyStore.SecretKeyEntry) store.getEntry(ALIAS, null)).getSecretKey();
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build());
            return generator.generateKey();
        }

        static synchronized List<StoredCookie> load(Context context, String profile) {
            List<StoredCookie> list = new ArrayList<>();
            String stored = context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(profile, null);
            if (stored == null) return list;
            try {
                byte[] blob = Base64.decode(stored, Base64.NO_WRAP);
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, blob, 0, 12));
                JSONArray array = new JSONArray(new String(cipher.doFinal(blob, 12, blob.length - 12), StandardCharsets.UTF_8));
                for (int i = 0; i < array.length(); i++) {
                    JSONObject o = array.getJSONObject(i);
                    StoredCookie c = new StoredCookie(o.getString("name"), o.getString("value"), o.getString("domain"),
                        o.optString("path", "/"), o.optLong("expires", 0));
                    if (!c.expired()) list.add(c);
                }
            } catch (Exception e) { clear(context, profile); }
            return list;
        }

        static synchronized void save(Context context, String profile, List<StoredCookie> cookies) {
            try {
                JSONArray array = new JSONArray();
                for (StoredCookie c : cookies) array.put(new JSONObject().put("name", c.name).put("value", c.value)
                    .put("domain", c.domain).put("path", c.path).put("expires", c.expires));
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.ENCRYPT_MODE, key());
                byte[] iv = cipher.getIV();
                byte[] body = cipher.doFinal(array.toString().getBytes(StandardCharsets.UTF_8));
                byte[] blob = new byte[iv.length + body.length];
                System.arraycopy(iv, 0, blob, 0, iv.length);
                System.arraycopy(body, 0, blob, iv.length, body.length);
                context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putString(profile, Base64.encodeToString(blob, Base64.NO_WRAP)).apply();
            } catch (Exception ignored) { }
        }

        static synchronized void clear(Context context, String profile) {
            context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(profile).apply();
        }
    }

    // MARK: API client

    static final class ApiError extends Exception {
        final int status;
        ApiError(int status, String message) { super(message); this.status = status; }
        boolean unauthorized() { return status == 401 || status == 403; }
    }

    static final class Cached {
        final Object json;
        final Long cachedAt;
        Cached(Object json, Long cachedAt) { this.json = json; this.cachedAt = cachedAt; }
    }

    /** JSON client for one paired PC. Requests carry the server's own Origin (same-origin mutation guard) and the device cookie. */
    static final class Api {
        final Context context;
        final Profile profile;
        private final boolean persists;
        private final List<StoredCookie> cookies = new ArrayList<>();

        Api(Context context, Profile profile, boolean persists) {
            this.context = context.getApplicationContext();
            this.profile = profile;
            this.persists = persists;
            if (persists) cookies.addAll(CookieVault.load(this.context, profile.id));
        }

        synchronized boolean hasCredentials() { return !cookies.isEmpty(); }
        synchronized List<StoredCookie> currentCookies() { return new ArrayList<>(cookies); }

        synchronized void signOut() {
            cookies.clear();
            CookieVault.clear(context, profile.id);
        }

        /** GETs are idempotent, so transient network failures are retried with backoff. */
        Object get(String path) throws ApiError {
            int attempt = 0;
            while (true) {
                try {
                    Object value = send("GET", path, null, null);
                    Connectivity.reachedServer();
                    return value;
                } catch (ApiError e) {
                    if (e.status >= 502 && e.status <= 504) {
                        Connectivity.serverDown();
                        throw new ApiError(0, "PCのDevMoterが応答していません。保存済みの内容を表示しています。");
                    }
                    throw e;
                } catch (java.io.IOException e) {
                    if (Connectivity.transient_(e) && attempt < 2) {
                        attempt++;
                        try { Thread.sleep(attempt == 1 ? 400 : 1500); } catch (InterruptedException i) { throw new ApiError(0, "中断しました。"); }
                        continue;
                    }
                    Connectivity.failed(e);
                    throw new ApiError(0, Connectivity.message(e));
                }
            }
        }

        Object post(String path, JSONObject body) throws ApiError { return mutate("POST", path, body == null ? new JSONObject() : body, null); }
        Object post(String path, JSONObject body, Map<String, String> headers) throws ApiError { return mutate("POST", path, body == null ? new JSONObject() : body, headers); }
        Object put(String path, JSONObject body) throws ApiError { return mutate("PUT", path, body, null); }
        Object delete(String path, Map<String, String> headers) throws ApiError { return mutate("DELETE", path, null, headers); }

        private Object mutate(String method, String path, JSONObject body, Map<String, String> headers) throws ApiError {
            try {
                Object value = send(method, path, body, headers);
                Connectivity.reachedServer();
                return value;
            } catch (java.io.IOException e) {
                Connectivity.failed(e);
                throw new ApiError(0, Connectivity.message(e));
            }
        }

        Cached cachedGet(String path) throws ApiError {
            try {
                Object json = get(path);
                Cache.get(context).store(profile.id, path, json);
                return new Cached(json, null);
            } catch (ApiError e) {
                if (e.status == 0) {
                    Cached hit = Cache.get(context).load(profile.id, path);
                    if (hit != null) return hit;
                }
                throw e;
            }
        }

        Object cached(String path) {
            Cached hit = Cache.get(context).load(profile.id, path);
            return hit == null ? null : hit.json;
        }

        void updateCache(String path, Object json) { Cache.get(context).store(profile.id, path, json); }

        String originHeader() { return profile.origin.endsWith("/") ? profile.origin.substring(0, profile.origin.length() - 1) : profile.origin; }

        URL resolve(String path) throws ApiError {
            try {
                URL base = new URL(originHeader() + "/");
                URL url = new URL(base, path);
                if (!"https".equals(url.getProtocol()) || !url.getHost().equalsIgnoreCase(base.getHost()) ||
                    url.getPort() != base.getPort() || url.getUserInfo() != null) throw new ApiError(0, "接続先URLが不正です。");
                return url;
            } catch (ApiError e) { throw e; } catch (Exception e) { throw new ApiError(0, "接続先URLが不正です。"); }
        }

        synchronized String cookieHeader(URL url) {
            StringBuilder header = new StringBuilder();
            for (StoredCookie c : cookies) {
                if (c.expired() || !c.matches(url)) continue;
                if (header.length() > 0) header.append("; ");
                header.append(c.name).append('=').append(c.value);
            }
            return header.toString();
        }

        void storeCookies(Map<String, List<String>> headers, URL url) {
            List<StoredCookie> fresh = new ArrayList<>();
            for (Map.Entry<String, List<String>> entry : headers.entrySet()) {
                if (entry.getKey() == null || !"set-cookie".equalsIgnoreCase(entry.getKey())) continue;
                for (String line : entry.getValue()) {
                    try {
                        for (HttpCookie c : HttpCookie.parse("set-cookie: " + line)) {
                            String domain = c.getDomain() == null ? url.getHost() : c.getDomain();
                            String path = c.getPath() == null ? "/" : c.getPath();
                            long expires = c.getMaxAge() < 0 ? 0 : System.currentTimeMillis() + c.getMaxAge() * 1000L;
                            if (c.getMaxAge() == 0) expires = 1;
                            fresh.add(new StoredCookie(c.getName(), c.getValue(), domain, path, expires));
                        }
                    } catch (IllegalArgumentException ignored) { }
                }
            }
            if (fresh.isEmpty()) return;
            List<StoredCookie> updated;
            synchronized (this) {
                for (Iterator<StoredCookie> it = cookies.iterator(); it.hasNext();) {
                    StoredCookie old = it.next();
                    for (StoredCookie c : fresh) if (c.name.equals(old.name) && c.path.equals(old.path)) { it.remove(); break; }
                }
                for (StoredCookie c : fresh) if (!c.value.isEmpty() && !c.expired()) cookies.add(c);
                updated = new ArrayList<>(cookies);
            }
            if (persists) CookieVault.save(context, profile.id, updated);
        }

        private Object send(String method, String path, JSONObject body, Map<String, String> headers) throws ApiError, java.io.IOException {
            URL url = resolve(path);
            HttpsURLConnection connection = (HttpsURLConnection) url.openConnection();
            try {
                connection.setInstanceFollowRedirects(false);
                connection.setUseCaches(false);
                connection.setConnectTimeout(15_000);
                connection.setReadTimeout(30_000);
                connection.setRequestMethod(method);
                connection.setRequestProperty("accept", "application/json");
                connection.setRequestProperty("origin", originHeader());
                if (headers != null) for (Map.Entry<String, String> h : headers.entrySet()) connection.setRequestProperty(h.getKey(), h.getValue());
                String cookie = cookieHeader(url);
                if (!cookie.isEmpty()) connection.setRequestProperty("cookie", cookie);
                if (body != null) {
                    byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                    connection.setRequestProperty("content-type", "application/json");
                    connection.setRequestProperty("x-pocket-operation-id", UUID.randomUUID().toString());
                    connection.setDoOutput(true);
                    connection.setFixedLengthStreamingMode(bytes.length);
                    try (OutputStream out = connection.getOutputStream()) { out.write(bytes); }
                }
                int status = connection.getResponseCode();
                storeCookies(connection.getHeaderFields(), url);
                InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
                String text = stream == null ? "" : readAll(stream);
                Object json = new JSONObject();
                if (!text.isEmpty()) {
                    try { json = new JSONTokener(text).nextValue(); } catch (Exception ignored) { }
                }
                if (status < 200 || status >= 300) {
                    String message = json instanceof JSONObject ? ((JSONObject) json).optString("error", "") : "";
                    if (message.isEmpty()) message = "HTTP " + status;
                    throw new ApiError(status, message);
                }
                return json;
            } finally { connection.disconnect(); }
        }
    }

    static String readAll(InputStream stream) throws java.io.IOException {
        try (InputStream in = stream) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[16384];
            int n;
            while ((n = in.read(buffer)) > 0) {
                out.write(buffer, 0, n);
                if (out.size() > 8 * 1024 * 1024) throw new java.io.IOException("response too large");
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    // MARK: JSON helpers

    static JSONArray list(Object value, String key) {
        value = unwrap(value);
        if (value instanceof JSONArray) return (JSONArray) value;
        if (key != null && value instanceof JSONObject) {
            JSONArray array = ((JSONObject) value).optJSONArray(key);
            if (array != null) return array;
        }
        return new JSONArray();
    }

    /** Newer OpenCode wraps proxied results as {"data": ...}; returns the payload in either shape. */
    static Object unwrap(Object value) {
        if (value instanceof JSONObject) {
            JSONObject o = (JSONObject) value;
            Object data = o.opt("data");
            if ((data instanceof JSONObject || data instanceof JSONArray) && !o.has("id")) return data;
        }
        return value;
    }

    static String string(Object value) {
        if (value instanceof String) return (String) value;
        if (value instanceof Number) {
            Number n = (Number) value;
            return n.doubleValue() == Math.rint(n.doubleValue()) ? String.valueOf(n.longValue()) : n.toString();
        }
        return null;
    }

    static long date(Object value) {
        if (!(value instanceof Number)) return 0;
        double raw = ((Number) value).doubleValue();
        return (long) (raw > 1e12 ? raw : raw * 1000);
    }

    // MARK: SQLite response cache (no-backup dir, per profile, 2 MB cap per entry)

    static final class Cache extends SQLiteOpenHelper {
        private static Cache shared;
        static final int MAX_BYTES = 2 * 1024 * 1024;

        static synchronized Cache get(Context context) {
            if (shared == null) shared = new Cache(context.getApplicationContext());
            return shared;
        }

        private Cache(Context context) {
            super(context, new File(context.getNoBackupFilesDir(), "cache.sqlite").getPath(), null, 1);
            setWriteAheadLoggingEnabled(true);
        }

        @Override public void onCreate(SQLiteDatabase db) {
            db.execSQL("CREATE TABLE IF NOT EXISTS responses (profile TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(profile, key))");
        }
        @Override public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) { }

        void store(String profile, String key, Object json) {
            String body = json.toString();
            if (body.length() > MAX_BYTES) return;
            IO.execute(() -> {
                try {
                    ContentValues values = new ContentValues();
                    values.put("profile", profile); values.put("key", key);
                    values.put("body", body); values.put("updated", System.currentTimeMillis());
                    getWritableDatabase().insertWithOnConflict("responses", null, values, SQLiteDatabase.CONFLICT_REPLACE);
                } catch (Exception ignored) { }
            });
        }

        Cached load(String profile, String key) {
            try (Cursor cursor = getReadableDatabase().rawQuery("SELECT body, updated FROM responses WHERE profile = ? AND key = ?", new String[]{profile, key})) {
                if (!cursor.moveToFirst()) return null;
                return new Cached(new JSONTokener(cursor.getString(0)).nextValue(), cursor.getLong(1));
            } catch (Exception e) { return null; }
        }

        void clear(String profile) {
            IO.execute(() -> {
                try { getWritableDatabase().delete("responses", "profile = ?", new String[]{profile}); } catch (Exception ignored) { }
            });
        }
    }

    // MARK: Connectivity (network path + server reachability)

    static final class Connectivity {
        static volatile boolean pathAvailable = true;
        static volatile boolean serverReachable = true;
        private static final List<Runnable> listeners = new CopyOnWriteArrayList<>();
        private static boolean started;

        static synchronized void start(Context context) {
            if (started) return;
            started = true;
            ConnectivityManager manager = context.getSystemService(ConnectivityManager.class);
            if (manager == null) return;
            pathAvailable = manager.getActiveNetwork() != null;
            manager.registerDefaultNetworkCallback(new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network network) {
                    if (!pathAvailable) serverReachable = true;
                    pathAvailable = true; changed();
                }
                @Override public void onLost(Network network) { pathAvailable = false; changed(); }
            });
        }

        static boolean offline() { return !pathAvailable || !serverReachable; }
        static void listen(Runnable r) { listeners.add(r); }
        static void unlisten(Runnable r) { listeners.remove(r); }
        private static void changed() { MAIN.post(() -> { for (Runnable r : listeners) r.run(); }); }
        static void reachedServer() { if (!serverReachable) { serverReachable = true; changed(); } }
        static void serverDown() { if (serverReachable) { serverReachable = false; changed(); } }
        static void failed(java.io.IOException e) { if (transient_(e)) serverDown(); }

        static boolean transient_(java.io.IOException e) {
            return e instanceof SocketTimeoutException || e instanceof ConnectException || e instanceof UnknownHostException ||
                e instanceof NoRouteToHostException || (e instanceof SocketException && !(e instanceof javax.net.ssl.SSLException));
        }

        static String message(java.io.IOException e) {
            if (e instanceof SSLException) return "PCのHTTPS証明書を検証できません。";
            if (!pathAvailable) return "オフラインです。保存済みの内容を表示しています。";
            if (e instanceof SocketTimeoutException) return "PCからの応答がタイムアウトしました。";
            if (e instanceof UnknownHostException || e instanceof ConnectException || e instanceof NoRouteToHostException)
                return "PCに接続できません。PCとTailscaleの状態を確認してください。";
            if (e instanceof SocketException) return "通信が切断されました。再接続しています…";
            return "通信エラー: " + e.getClass().getSimpleName();
        }
    }
}
