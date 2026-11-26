# Keep JavascriptInterface bridge methods intact if R8 is ever enabled
-keepclassmembers class com.focus.signalbrowser.SignalBridge {
    @android.webkit.JavascriptInterface <methods>;
}
