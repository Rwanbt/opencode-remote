package ai.opencode.remote.rune.dev;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import java.security.GeneralSecurityException;
import java.security.Key;
import java.security.KeyStore;

import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;

/**
 * AES-GCM secret key held entirely inside AndroidKeyStore, one alias per credential store.
 *
 * <p>Key material is generated and used inside AndroidKeyStore only and is never persisted by us.
 * Each credential store passes its own dedicated alias so unrelated stores never share a key
 * (task-watch credentials vs. the WebView page's opt-in sign-in credentials). The returned key is
 * used only through {@link TaskWatchCrypto}'s versioned AES-GCM envelope.
 */
final class AndroidKeystoreKeyProvider implements TaskWatchCrypto.KeyProvider {
    private final String alias;

    AndroidKeystoreKeyProvider(String alias) {
        this.alias = alias;
    }

    @Override public synchronized SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(alias)) {
            Key key = store.getKey(alias, null);
            if (key instanceof SecretKey) return (SecretKey) key;
            throw new GeneralSecurityException("unexpected credential key type");
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(alias,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build());
        return generator.generateKey();
    }
}
