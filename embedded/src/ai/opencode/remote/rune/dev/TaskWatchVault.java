package ai.opencode.remote.rune.dev;

import java.security.GeneralSecurityException;

/**
 * Encrypted persistence and fail-closed migration of task-watch credentials.
 *
 * <p>Only the versioned AES-GCM envelope is kept in preferences. Legacy plaintext
 * {@code server}/{@code auth} entries are migrated on first load and removed; any decryption or
 * parsing failure clears the stored watch credentials and returns {@code null}.
 */
final class TaskWatchVault {
    static final String KEY_CREDENTIALS = "credentials";
    static final String LEGACY_SERVER = "server";
    static final String LEGACY_AUTH = "auth";

    interface Prefs {
        String get(String key);
        void update(String putKey, String putValue, String... removeKeys);
        void remove(String... keys);
    }

    static final class Credentials {
        final String server;
        final String auth;

        Credentials(String server, String auth) {
            this.server = server;
            this.auth = auth;
        }
    }

    private TaskWatchVault() { }

    static Credentials load(Prefs prefs, TaskWatchCrypto.KeyProvider keys) {
        String encrypted = prefs.get(KEY_CREDENTIALS);
        String legacyServer = prefs.get(LEGACY_SERVER);
        String legacyAuth = prefs.get(LEGACY_AUTH);
        if (encrypted != null) {
            try {
                Credentials decoded = unpack(TaskWatchCrypto.open(encrypted, keys.key()));
                if (legacyServer != null || legacyAuth != null) {
                    prefs.remove(LEGACY_SERVER, LEGACY_AUTH);
                }
                return decoded;
            } catch (Exception e) {
                clear(prefs);
                return null;
            }
        }
        if (legacyServer == null && legacyAuth == null) return null;
        if (legacyServer == null || legacyAuth == null) {
            clear(prefs);
            return null;
        }
        try {
            String envelope = TaskWatchCrypto.seal(pack(legacyServer, legacyAuth), keys.key());
            prefs.update(KEY_CREDENTIALS, envelope, LEGACY_SERVER, LEGACY_AUTH);
            return new Credentials(legacyServer, legacyAuth);
        } catch (Exception e) {
            clear(prefs);
            return null;
        }
    }

    static boolean save(Prefs prefs, TaskWatchCrypto.KeyProvider keys, String server, String auth) {
        try {
            if (server == null || auth == null) throw new GeneralSecurityException("missing credentials");
            String envelope = TaskWatchCrypto.seal(pack(server, auth), keys.key());
            prefs.update(KEY_CREDENTIALS, envelope, LEGACY_SERVER, LEGACY_AUTH);
            return true;
        } catch (Exception e) {
            clear(prefs);
            return false;
        }
    }

    static void clear(Prefs prefs) {
        prefs.remove(KEY_CREDENTIALS, LEGACY_SERVER, LEGACY_AUTH);
    }

    private static String pack(String server, String auth) {
        return server.length() + ":" + server + auth;
    }

    private static Credentials unpack(String payload) throws GeneralSecurityException {
        int colon = payload.indexOf(':');
        if (colon <= 0 || colon > 10) throw new GeneralSecurityException("malformed payload");
        int length;
        try {
            length = Integer.parseInt(payload.substring(0, colon));
        } catch (NumberFormatException e) {
            throw new GeneralSecurityException("malformed payload", e);
        }
        int start = colon + 1;
        if (length <= 0 || start + length > payload.length()) {
            throw new GeneralSecurityException("malformed payload");
        }
        String server = payload.substring(start, start + length);
        String auth = payload.substring(start + length);
        if (auth.isEmpty()) throw new GeneralSecurityException("missing auth");
        return new Credentials(server, auth);
    }
}
