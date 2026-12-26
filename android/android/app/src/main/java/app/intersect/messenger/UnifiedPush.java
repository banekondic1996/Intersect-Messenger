package app.intersect.messenger;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.os.Build;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

/**
 * UnifiedPush connector, written straight against the UnifiedPush Android specification (broadcast intents), so no extra library is needed.
 * A "distributor" app (for example ntfy) is installed by the user. We register with it, it gives us an endpoint URL, and the server POSTs content-free wake-ups to that URL.
 */
final class UnifiedPush {
    static final String A_REGISTER = "org.unifiedpush.android.distributor.REGISTER";
    static final String A_UNREGISTER = "org.unifiedpush.android.distributor.UNREGISTER";
    private static final String PREFS = "unifiedpush";
    private UnifiedPush() {}

    private static SharedPreferences p(Context c) { return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE); }

    /** Installed distributor apps: [package, label] pairs. */
    static List<String[]> distributors(Context c) {
        List<String[]> out = new ArrayList<>();
        PackageManager pm = c.getPackageManager();
        List<ResolveInfo> l = pm.queryBroadcastReceivers(new Intent(A_REGISTER), 0);
        for (ResolveInfo ri : l) {
            String pkg = ri.activityInfo.packageName;
            if (pkg.equals(c.getPackageName())) continue;
            String label = pkg;
            try { label = String.valueOf(pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0))); } catch (Exception ignored) {}
            out.add(new String[] { pkg, label });
        }
        return out;
    }

    static String distributor(Context c) { return p(c).getString("d", ""); }
    static String endpoint(Context c) { return p(c).getString("e", ""); }
    static String token(Context c) { return p(c).getString("t", ""); }
    static void setEndpoint(Context c, String e) { p(c).edit().putString("e", e == null ? "" : e).apply(); }

    private static PendingIntent pi(Context c) {
        int fl = Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0;
        return PendingIntent.getBroadcast(c, 0, new Intent().setPackage(c.getPackageName()), fl);
    }

    static boolean register(Context c, String dist) {
        SharedPreferences sp = p(c);
        String old = sp.getString("d", "");
        if (!old.isEmpty() && !old.equals(dist)) unregister(c);
        String t = sp.getString("t", "");
        if (t.isEmpty()) t = UUID.randomUUID().toString();
        sp.edit().putString("d", dist).putString("t", t).apply();
        Intent i = new Intent(A_REGISTER).setPackage(dist);
        i.putExtra("token", t);
        i.putExtra("application", c.getPackageName());
        i.putExtra("message", "Intersect Messenger");
        i.putExtra("pi", pi(c));
        i.putStringArrayListExtra("features", new ArrayList<>());
        try { c.sendBroadcast(i); return true; } catch (Exception e) { return false; }
    }

    static void unregister(Context c) {
        SharedPreferences sp = p(c);
        String d = sp.getString("d", ""), t = sp.getString("t", "");
        if (!d.isEmpty() && !t.isEmpty()) {
            Intent i = new Intent(A_UNREGISTER).setPackage(d);
            i.putExtra("token", t);
            i.putExtra("application", c.getPackageName());
            i.putExtra("pi", pi(c));
            try { c.sendBroadcast(i); } catch (Exception ignored) {}
        }
        sp.edit().clear().apply();
    }
}
