package app.intersect.messenger;

import android.content.Context;
import com.google.firebase.FirebaseApp;

/** Firebase is only there when the APK was built with android/app/google-services.json (the google-services plugin then initialises it). Without it the app uses UnifiedPush. */
final class Firebase {
    private Firebase() {}

    static boolean available(Context c) {
        try { return !FirebaseApp.getApps(c).isEmpty(); } catch (Throwable e) { return false; }
    }
}
