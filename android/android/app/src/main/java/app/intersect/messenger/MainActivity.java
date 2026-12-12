package app.intersect.messenger;

import android.graphics.Color;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.FrameLayout;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    /** Set from the page when the screen lock is on: hide the app in the task switcher and cover it while in the background. */
    static volatile boolean privacy = false;
    static MainActivity current;
    static volatile boolean foreground = false;
    private View cover;

    void applyPrivacy() {
        runOnUiThread(() -> {
            if (privacy) getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            else { getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE); uncover(); }
        });
    }

    void cover() {
        if (cover != null) return;
        cover = new View(this);
        cover.setBackgroundColor(Color.parseColor("#0B0E14"));
        ((ViewGroup) getWindow().getDecorView()).addView(cover, new FrameLayout.LayoutParams(-1, -1));
    }

    void uncover() {
        runOnUiThread(() -> {
            if (cover != null) { ((ViewGroup) getWindow().getDecorView()).removeView(cover); cover = null; }
        });
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(IntersectNativePlugin.class);
        super.onCreate(savedInstanceState);
        current = this;
        // Hardware Back: ask the page first (close sheet / chat); only minimize the app when there is nothing left to close
        getOnBackPressedDispatcher().addCallback(this, new androidx.activity.OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                try {
                    getBridge().getWebView().evaluateJavascript("(function(){try{return window.__nativeBack?window.__nativeBack():false}catch(e){return false}})()",
                        v -> { if (!"true".equals(v)) moveTaskToBack(true); });
                } catch (Exception e) { moveTaskToBack(true); }
            }
        });
        deliverLink(getIntent());
        // a ringing call must be able to show over the lock screen
        if (android.os.Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true); }
    }

    private void deliverLink(android.content.Intent i) {
        if (i != null && i.getData() != null && "intersect-messenger".equals(i.getData().getScheme())) IntersectNativePlugin.deliver(i.getData().toString());
    }

    @Override
    protected void onNewIntent(android.content.Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        deliverLink(intent);
    }

    @Override
    public void onResume() {
        super.onResume();
        foreground = true;
        if (cover != null) new Handler(Looper.getMainLooper()).postDelayed(this::uncover, 1500);   // safety: never stay covered
    }

    @Override
    public void onPause() {
        foreground = false;
        if (privacy) cover();
        super.onPause();
        // Keep the page running in the background (websocket, Matrix sync) while the foreground service holds the process alive.
        try { if (getBridge() != null && getBridge().getWebView() != null) getBridge().getWebView().resumeTimers(); } catch (Exception ignored) {}
    }
}
