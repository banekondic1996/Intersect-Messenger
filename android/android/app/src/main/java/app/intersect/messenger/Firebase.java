package app.intersect.messenger;

import android.content.Context;
import android.content.SharedPreferences;
import com.google.firebase.FirebaseApp;
import com.google.firebase.FirebaseOptions;

/** Firebase is configured at runtime from the Intersect server (no google-services.json). The settings are kept so a message can wake the app after a restart. */
final class Firebase {
    private static final String PREFS = "firebase";
    private Firebase() {}

    static boolean init(Context c, String projectId, String appId, String apiKey, String senderId) {
        try {
            c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("p", projectId).putString("a", appId).putString("k", apiKey).putString("s", senderId).apply();
            return ensure(c);
        } catch (Exception e) { return false; }
    }

    /** Called from Application.onCreate as well, so FCM works when the process was started by a push. */
    static boolean ensure(Context c) {
        try {
            if (!FirebaseApp.getApps(c).isEmpty()) return true;
            SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String pid = p.getString("p", null), aid = p.getString("a", null), key = p.getString("k", null);
            if (pid == null || aid == null || key == null) return false;
            FirebaseApp.initializeApp(c, new FirebaseOptions.Builder().setProjectId(pid).setApplicationId(aid).setApiKey(key).setGcmSenderId(p.getString("s", "")).build());
            return true;
        } catch (Exception e) { return false; }
    }
}
