package ai.opencode.remote.rune.dev;

import java.security.GeneralSecurityException;
import java.util.Base64;
import java.util.HashMap;
import java.util.Map;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;

/** Host-runnable checks for TaskWatch credential envelope, migration and fail-closed behavior. */
public final class TaskWatchVaultTest {
    private static final String SERVER = "https://server.example.test";
    private static final String AUTH = "Basic dXNlcjpzZWNyZXQtdG9rZW4=";
    private static int checks;

    public static void main(String[] args) throws Exception {
        SecretKey key = newKey();
        TaskWatchCrypto.KeyProvider keys = () -> key;

        envelopeRoundTrip(key);
        savesOnlyEncryptedEnvelope(keys);
        migratesLegacyPlaintext(keys);
        failsClosedOnCorruption(key, keys);
        failsClosedOnMissingKey(key);
        rejectsPartialLegacyEntries(keys);
        saveFailureClearsCredentials(keys);

        System.out.println("TaskWatchVaultTest: " + checks + " checks passed");
    }

    private static void envelopeRoundTrip(SecretKey key) throws Exception {
        String plain = "server-and-token";
        String first = TaskWatchCrypto.seal(plain, key);
        String second = TaskWatchCrypto.seal(plain, key);
        check(first.startsWith("v1:"), "envelope carries format/version marker");
        check(first.split(":", -1).length == 3, "envelope carries IV and ciphertext fields");
        check(!first.equals(second), "random IV yields distinct ciphertexts");
        check(!first.contains(plain), "envelope does not expose plaintext");
        check(plain.equals(TaskWatchCrypto.open(first, key)), "envelope decrypts to plaintext");
        String[] parts = first.split(":", -1);
        check(Base64.getDecoder().decode(parts[1]).length > 0, "IV field is non-empty");
    }

    private static void savesOnlyEncryptedEnvelope(TaskWatchCrypto.KeyProvider keys) {
        MemoryPrefs prefs = new MemoryPrefs();
        check(TaskWatchVault.save(prefs, keys, SERVER, AUTH), "save succeeds");
        String stored = prefs.get(TaskWatchVault.KEY_CREDENTIALS);
        check(stored != null && stored.startsWith("v1:"), "preferences hold versioned envelope");
        check(!stored.contains(SERVER) && !stored.contains("secret-token"), "preferences expose no plaintext");
        check(prefs.get("server") == null && prefs.get("auth") == null, "legacy plaintext keys remain absent");
        TaskWatchVault.Credentials loaded = TaskWatchVault.load(prefs, keys);
        check(loaded != null && SERVER.equals(loaded.server) && AUTH.equals(loaded.auth), "load returns saved credentials");
    }

    private static void migratesLegacyPlaintext(TaskWatchCrypto.KeyProvider keys) {
        MemoryPrefs prefs = new MemoryPrefs();
        prefs.put("server", SERVER);
        prefs.put("auth", AUTH);
        TaskWatchVault.Credentials loaded = TaskWatchVault.load(prefs, keys);
        check(loaded != null && SERVER.equals(loaded.server) && AUTH.equals(loaded.auth), "legacy credentials still load");
        String stored = prefs.get(TaskWatchVault.KEY_CREDENTIALS);
        check(stored != null && stored.startsWith("v1:"), "legacy credentials rewritten encrypted");
        check(!stored.contains(SERVER) && !stored.contains(AUTH), "migrated envelope hides legacy values");
        check(prefs.get("server") == null && prefs.get("auth") == null, "plaintext entries removed after migration");
        TaskWatchVault.Credentials again = TaskWatchVault.load(prefs, keys);
        check(again != null && SERVER.equals(again.server) && AUTH.equals(again.auth), "migrated credentials reload");
    }

    private static void failsClosedOnCorruption(SecretKey key, TaskWatchCrypto.KeyProvider keys) throws Exception {
        MemoryPrefs tampered = new MemoryPrefs();
        check(TaskWatchVault.save(tampered, keys, SERVER, AUTH), "seed tampered case");
        String envelope = tampered.get(TaskWatchVault.KEY_CREDENTIALS);
        String[] parts = envelope.split(":", -1);
        byte[] ciphertext = Base64.getDecoder().decode(parts[2]);
        ciphertext[0] ^= 0x01;
        tampered.put(TaskWatchVault.KEY_CREDENTIALS,
                parts[0] + ":" + parts[1] + ":" + Base64.getEncoder().encodeToString(ciphertext));
        check(TaskWatchVault.load(tampered, keys) == null, "tampered ciphertext rejected");
        check(tampered.isEmpty(), "tampered credentials cleared");

        MemoryPrefs badIv = new MemoryPrefs();
        check(TaskWatchVault.save(badIv, keys, SERVER, AUTH), "seed bad IV case");
        String[] ivParts = badIv.get(TaskWatchVault.KEY_CREDENTIALS).split(":", -1);
        byte[] iv = Base64.getDecoder().decode(ivParts[1]);
        iv[0] ^= 0x01;
        badIv.put(TaskWatchVault.KEY_CREDENTIALS,
                ivParts[0] + ":" + Base64.getEncoder().encodeToString(iv) + ":" + ivParts[2]);
        check(TaskWatchVault.load(badIv, keys) == null && badIv.isEmpty(), "tampered IV fails closed");

        MemoryPrefs wrongVersion = new MemoryPrefs();
        wrongVersion.put(TaskWatchVault.KEY_CREDENTIALS, "v2:AAAA:BBBB");
        check(TaskWatchVault.load(wrongVersion, keys) == null && wrongVersion.isEmpty(), "unknown version fails closed");

        MemoryPrefs malformed = new MemoryPrefs();
        malformed.put(TaskWatchVault.KEY_CREDENTIALS, "v1:*not-base64*:AAAA");
        check(TaskWatchVault.load(malformed, keys) == null && malformed.isEmpty(), "malformed envelope fails closed");

        MemoryPrefs badPayload = new MemoryPrefs();
        badPayload.put(TaskWatchVault.KEY_CREDENTIALS, TaskWatchCrypto.seal("not-a-valid-payload", key));
        check(TaskWatchVault.load(badPayload, keys) == null && badPayload.isEmpty(), "invalid payload fails closed");

        MemoryPrefs corruptedWithLegacy = new MemoryPrefs();
        corruptedWithLegacy.put(TaskWatchVault.KEY_CREDENTIALS, "v1:AAAA:BBBB");
        corruptedWithLegacy.put(TaskWatchVault.LEGACY_SERVER, SERVER);
        corruptedWithLegacy.put(TaskWatchVault.LEGACY_AUTH, AUTH);
        check(TaskWatchVault.load(corruptedWithLegacy, keys) == null, "no plaintext fallback when envelope fails");
        check(corruptedWithLegacy.isEmpty(), "failed envelope also clears legacy plaintext");
    }

    private static void failsClosedOnMissingKey(SecretKey key) throws Exception {
        MemoryPrefs prefs = new MemoryPrefs();
        check(TaskWatchVault.save(prefs, () -> key, SERVER, AUTH), "seed missing-key case");
        SecretKey other = newKey();
        check(TaskWatchVault.load(prefs, () -> other) == null, "wrong key rejected");
        check(prefs.isEmpty(), "wrong key clears stored credentials");

        MemoryPrefs tooMany = new MemoryPrefs();
        check(TaskWatchVault.save(tooMany, () -> key, SERVER, AUTH), "seed unavailable-key case");
        check(TaskWatchVault.load(tooMany, () -> { throw new GeneralSecurityException("key unavailable"); }) == null,
                "unavailable key returns null");
        check(tooMany.isEmpty(), "unavailable key clears stored credentials");
    }

    private static void rejectsPartialLegacyEntries(TaskWatchCrypto.KeyProvider keys) {
        MemoryPrefs onlyServer = new MemoryPrefs();
        onlyServer.put(TaskWatchVault.LEGACY_SERVER, SERVER);
        check(TaskWatchVault.load(onlyServer, keys) == null && onlyServer.isEmpty(), "partial server entry cleared");

        MemoryPrefs onlyAuth = new MemoryPrefs();
        onlyAuth.put(TaskWatchVault.LEGACY_AUTH, AUTH);
        check(TaskWatchVault.load(onlyAuth, keys) == null && onlyAuth.isEmpty(), "partial auth entry cleared");
    }

    private static void saveFailureClearsCredentials(TaskWatchCrypto.KeyProvider keys) throws Exception {
        MemoryPrefs prefs = new MemoryPrefs();
        check(TaskWatchVault.save(prefs, keys, SERVER, AUTH), "seed save-failure case");
        check(!TaskWatchVault.save(prefs, () -> { throw new GeneralSecurityException("encrypt failed"); },
                "https://other.example.test", "Basic b3RoZXI="), "failed save reports false");
        check(prefs.isEmpty(), "failed save clears prior encrypted credentials");
        check(!TaskWatchVault.save(prefs, keys, null, AUTH) && prefs.isEmpty(), "null input fails closed");
    }

    private static SecretKey newKey() throws Exception {
        KeyGenerator generator = KeyGenerator.getInstance("AES");
        generator.init(256);
        return generator.generateKey();
    }

    private static void check(boolean condition, String label) {
        checks++;
        if (!condition) throw new AssertionError(label);
    }

    private static final class MemoryPrefs implements TaskWatchVault.Prefs {
        private final Map<String, String> values = new HashMap<>();

        @Override public String get(String key) {
            return values.get(key);
        }

        @Override public void update(String putKey, String putValue, String... removeKeys) {
            values.put(putKey, putValue);
            for (String key : removeKeys) values.remove(key);
        }

        @Override public void remove(String... keys) {
            for (String key : keys) values.remove(key);
        }

        void put(String key, String value) {
            values.put(key, value);
        }

        boolean isEmpty() {
            return values.isEmpty();
        }
    }
}
