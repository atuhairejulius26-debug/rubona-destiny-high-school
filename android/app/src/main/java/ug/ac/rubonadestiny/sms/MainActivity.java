package ug.ac.rubonadestiny.sms;

import android.os.Bundle;
import android.view.View;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        WebView webView = getBridge().getWebView();
        if (webView != null) {
            // Keep screen static inside app: prevent overscroll bounce/stretch and horizontal drift
            webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
            webView.setHorizontalScrollBarEnabled(false);

            WebSettings settings = webView.getSettings();
            settings.setDomStorageEnabled(true);
            settings.setDatabaseEnabled(true);
            settings.setAllowFileAccess(true);
            settings.setSupportZoom(false);
            settings.setBuiltInZoomControls(false);
            settings.setDisplayZoomControls(false);

            // Keep all navigation strictly inside this standalone offline app (never launch external browser)
            webView.setWebViewClient(new BridgeWebViewClient(getBridge()) {
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    String url = request != null && request.getUrl() != null ? request.getUrl().toString() : "";
                    if (url.startsWith("https://localhost") || url.startsWith("http://localhost") || url.startsWith("blob:") || url.startsWith("data:")) {
                        return super.shouldOverrideUrlLoading(view, request);
                    }
                    // Block opening external browser apps
                    return true;
                }
            });
        }
    }
}
