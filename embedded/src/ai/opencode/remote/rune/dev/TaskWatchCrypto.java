package ai.opencode.remote.rune.dev;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.Base64;
import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Versioned AES-GCM envelope for persisted task-watch credentials. */
final class TaskWatchCrypto {
    static final String MARK = "v1";
    private static final String SEPARATOR = ":";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final int TAG_BITS = 128;

    interface KeyProvider {
        SecretKey key() throws Exception;
    }

    private TaskWatchCrypto() { }

    /** Seals UTF-8 plaintext as {@code v1:<base64 iv>:<base64 ciphertext+tag>}. */
    static String seal(String plaintext, SecretKey key) throws GeneralSecurityException {
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        cipher.init(Cipher.ENCRYPT_MODE, key);
        byte[] iv = cipher.getIV();
        if (iv == null || iv.length == 0) throw new GeneralSecurityException("missing IV");
        byte[] ciphertext = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
        Base64.Encoder base64 = Base64.getEncoder();
        return MARK + SEPARATOR + base64.encodeToString(iv) + SEPARATOR + base64.encodeToString(ciphertext);
    }

    /** Opens an envelope, rejecting unknown versions, malformed fields and failed authentication. */
    static String open(String envelope, SecretKey key) throws GeneralSecurityException {
        if (envelope == null) throw new GeneralSecurityException("missing envelope");
        String[] parts = envelope.split(SEPARATOR, -1);
        if (parts.length != 3 || !MARK.equals(parts[0])) {
            throw new GeneralSecurityException("unsupported envelope");
        }
        try {
            byte[] iv = Base64.getDecoder().decode(parts[1]);
            byte[] ciphertext = Base64.getDecoder().decode(parts[2]);
            if (iv.length == 0 || ciphertext.length < TAG_BITS / 8) {
                throw new GeneralSecurityException("malformed envelope");
            }
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(TAG_BITS, iv));
            return new String(cipher.doFinal(ciphertext), StandardCharsets.UTF_8);
        } catch (IllegalArgumentException e) {
            throw new GeneralSecurityException("malformed envelope", e);
        }
    }
}
