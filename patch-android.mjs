import fs from 'node:fs';
import path from 'node:path';

// 1. Ensure www/index.html exists (auto-handles sema.html if named differently)
const wwwDir = path.resolve('www');
const wwwIndex = path.join(wwwDir, 'index.html');
fs.mkdirSync(wwwDir, { recursive: true });

const fallbackCandidates = [
  path.join(wwwDir, 'sema.html'),
  path.resolve('sema.html'),
  path.resolve('index.html'),
];

if (!fs.existsSync(wwwIndex)) {
  for (const candidate of fallbackCandidates) {
    if (fs.existsSync(candidate)) {
      fs.copyFileSync(candidate, wwwIndex);
      console.log(`Copied ${candidate} -> www/index.html`);
      break;
    }
  }
}

const androidRoot = path.resolve('android');
if (!fs.existsSync(androidRoot)) {
  console.log('Android folder not created yet. Run "npx cap add android" first.');
  process.exit(0);
}

// 2. Patch AndroidManifest.xml with Microphone, Vibration, Internet & RecognitionService <queries>
const manifestPath = path.join(androidRoot, 'app/src/main/AndroidManifest.xml');
let manifest = fs.readFileSync(manifestPath, 'utf8');

const manifestAdditions = [];

if (!manifest.includes('android.permission.RECORD_AUDIO')) {
  manifestAdditions.push(
    '    <uses-permission android:name="android.permission.RECORD_AUDIO" />',
    '    <uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />',
    '    <uses-feature android:name="android.hardware.microphone" android:required="false" />'
  );
}

if (!manifest.includes('android.permission.VIBRATE')) {
  manifestAdditions.push('    <uses-permission android:name="android.permission.VIBRATE" />');
}

if (!manifest.includes('android.permission.WAKE_LOCK')) {
  manifestAdditions.push('    <uses-permission android:name="android.permission.WAKE_LOCK" />');
}

// Required on Android 11+ (API 30+) so SpeechRecognizer is visible to the app
if (!manifest.includes('android.speech.RecognitionService')) {
  manifestAdditions.push(
    '    <queries>',
    '        <intent>',
    '            <action android:name="android.speech.RecognitionService" />',
    '        </intent>',
    '    </queries>'
  );
}

if (manifestAdditions.length > 0) {
  manifest = manifest.replace(
    '</manifest>',
    `\n    <!-- Sema Native Speech & Accessibility Permissions -->\n${manifestAdditions.join('\n')}\n</manifest>`
  );
  fs.writeFileSync(manifestPath, manifest, 'utf8');
  console.log('Patched AndroidManifest.xml with SpeechRecognizer queries & permissions.');
}

// 3. Write Native SemaSpeechPlugin.java
const javaPkgDir = path.join(androidRoot, 'app/src/main/java/et/sema/deafapp');
fs.mkdirSync(javaPkgDir, { recursive: true });

const semaSpeechPluginJava = `package et.sema.deafapp;

import android.Manifest;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.ArrayList;

@CapacitorPlugin(
    name = "SemaSpeech",
    permissions = {
        @Permission(
            strings = { Manifest.permission.RECORD_AUDIO },
            alias = "microphone"
        )
    }
)
public class SemaSpeechPlugin extends Plugin {

    private SpeechRecognizer speechRecognizer;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private boolean shouldKeepListening = false;
    private boolean continuous = true;
    private boolean preferOffline = false;
    private boolean partialResults = true;
    private String currentLanguage = "am-ET";
    private long lastRmsEmitTime = 0L;

    private final Runnable restartRunnable = this::startListeningInternal;

    @PluginMethod
    public void available(PluginCall call) {
        boolean isAvailable = SpeechRecognizer.isRecognitionAvailable(getContext());
        boolean onDeviceAvailable = false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                onDeviceAvailable = SpeechRecognizer.isOnDeviceRecognitionAvailable(getContext());
            } catch (Exception ignored) {
                onDeviceAvailable = false;
            }
        }
        JSObject ret = new JSObject();
        ret.put("available", isAvailable);
        ret.put("onDeviceAvailable", onDeviceAvailable);
        call.resolve(ret);
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (!SpeechRecognizer.isRecognitionAvailable(getContext())) {
            call.reject("Speech recognition service is not available on this device. Please install or enable Google Speech Services.");
            return;
        }

        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "micPermissionCallback");
            return;
        }

        beginSession(call);
    }

    @PermissionCallback
    private void micPermissionCallback(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            beginSession(call);
        } else {
            call.reject("Microphone permission is required for live captions.");
        }
    }

    private void beginSession(PluginCall call) {
        currentLanguage = call.getString("language", "am-ET");
        preferOffline = Boolean.TRUE.equals(call.getBoolean("preferOffline", false));
        partialResults = Boolean.TRUE.equals(call.getBoolean("partialResults", true));
        continuous = Boolean.TRUE.equals(call.getBoolean("continuous", true));
        shouldKeepListening = true;

        mainHandler.post(() -> {
            startListeningInternal();
            JSObject ret = new JSObject();
            ret.put("started", true);
            ret.put("language", currentLanguage);
            ret.put("preferOffline", preferOffline);
            call.resolve(ret);
        });
    }

    private void startListeningInternal() {
        if (!shouldKeepListening || getContext() == null) {
            return;
        }

        mainHandler.removeCallbacks(restartRunnable);
        destroyRecognizerInternal();

        try {
            speechRecognizer = SpeechRecognizer.createSpeechRecognizer(getContext());
            speechRecognizer.setRecognitionListener(new RecognitionListener() {
                @Override
                public void onReadyForSpeech(Bundle params) {
                    emitState("started");
                }

                @Override
                public void onBeginningOfSpeech() {
                    // Speech detected
                }

                @Override
                public void onRmsChanged(float rmsdB) {
                    long now = System.currentTimeMillis();
                    if (now - lastRmsEmitTime < 75L) {
                        return;
                    }
                    lastRmsEmitTime = now;
                    float norm = Math.max(0f, Math.min(1f, (rmsdB + 2f) / 12f));
                    JSObject lvl = new JSObject();
                    lvl.put("level", norm);
                    lvl.put("rms", rmsdB);
                    notifyListeners("audioLevel", lvl);
                }

                @Override
                public void onBufferReceived(byte[] buffer) {
                    // Unused
                }

                @Override
                public void onEndOfSpeech() {
                    // Waiting for final result
                }

                @Override
                public void onError(int error) {
                    if (!shouldKeepListening) {
                        return;
                    }

                    // Normal silence/pause during class or meetings: restart smoothly
                    if (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
                        if (continuous) {
                            scheduleRestart(220L);
                        } else {
                            shouldKeepListening = false;
                            emitState("stopped");
                        }
                        return;
                    }

                    if (error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY) {
                        if (continuous) {
                            scheduleRestart(450L);
                        }
                        return;
                    }

                    if (error == SpeechRecognizer.ERROR_CLIENT) {
                        return;
                    }

                    JSObject err = new JSObject();
                    err.put("code", error);
                    err.put("message", getFriendlyError(error));
                    notifyListeners("error", err);

                    if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS || error == SpeechRecognizer.ERROR_AUDIO) {
                        shouldKeepListening = false;
                        emitState("stopped");
                    } else if (continuous) {
                        scheduleRestart(900L);
                    }
                }

                @Override
                public void onResults(Bundle results) {
                    ArrayList<String> matches = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                    if (matches != null && !matches.isEmpty()) {
                        String text = matches.get(0) != null ? matches.get(0).trim() : "";
                        if (!text.isEmpty()) {
                            JSObject obj = new JSObject();
                            obj.put("text", text);
                            obj.put("matches", new JSArray(matches));
                            notifyListeners("finalResults", obj);
                        }
                    }

                    if (continuous && shouldKeepListening) {
                        scheduleRestart(120L);
                    } else {
                        shouldKeepListening = false;
                        emitState("stopped");
                    }
                }

                @Override
                public void onPartialResults(Bundle partial) {
                    ArrayList<String> matches = partial.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                    if (matches != null && !matches.isEmpty()) {
                        String text = matches.get(0) != null ? matches.get(0).trim() : "";
                        if (!text.isEmpty()) {
                            JSObject obj = new JSObject();
                            obj.put("text", text);
                            obj.put("matches", new JSArray(matches));
                            notifyListeners("partialResults", obj);
                        }
                    }
                }

                @Override
                public void onEvent(int eventType, Bundle params) {
                    // Unused
                }
            });

            Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, currentLanguage);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, currentLanguage);
            intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, partialResults);
            intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3);
            intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, preferOffline);
            intent.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, getContext().getPackageName());
            intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 2000L);
            intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 1500L);

            speechRecognizer.startListening(intent);
            emitState("started");
        } catch (Exception ex) {
            JSObject err = new JSObject();
            err.put("code", -1);
            err.put("message", ex.getMessage() != null ? ex.getMessage() : "Could not start speech recognizer.");
            notifyListeners("error", err);
            shouldKeepListening = false;
            emitState("stopped");
        }
    }

    private void scheduleRestart(long delayMs) {
        mainHandler.removeCallbacks(restartRunnable);
        if (shouldKeepListening) {
            mainHandler.postDelayed(restartRunnable, delayMs);
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        shouldKeepListening = false;
        mainHandler.post(() -> {
            mainHandler.removeCallbacks(restartRunnable);
            destroyRecognizerInternal();
            emitState("stopped");
            JSObject ret = new JSObject();
            ret.put("stopped", true);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void openOfflineSpeechSettings(PluginCall call) {
        mainHandler.post(() -> {
            Intent[] intents = new Intent[] {
                new Intent("com.android.settings.VOICE_INPUT_SETTINGS"),
                new Intent(Settings.ACTION_INPUT_METHOD_SETTINGS),
                new Intent(Settings.ACTION_SETTINGS)
            };
            boolean opened = false;
            for (Intent intent : intents) {
                try {
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(intent);
                    opened = true;
                    break;
                } catch (Exception ignored) {
                    // Try next fallback settings screen
                }
            }
            JSObject ret = new JSObject();
            ret.put("opened", opened);
            call.resolve(ret);
        });
    }

    private void destroyRecognizerInternal() {
        if (speechRecognizer != null) {
            try {
                speechRecognizer.cancel();
            } catch (Exception ignored) {}
            try {
                speechRecognizer.destroy();
            } catch (Exception ignored) {}
            speechRecognizer = null;
        }
    }

    private void emitState(String status) {
        JSObject state = new JSObject();
        state.put("status", status);
        notifyListeners("listeningState", state);
    }

    private String getFriendlyError(int code) {
        switch (code) {
            case SpeechRecognizer.ERROR_NETWORK:
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
                return "Network error. Switch to Fast Offline mode or download Google offline language packs in Tools.";
            case SpeechRecognizer.ERROR_AUDIO:
                return "Audio recording error. Close other apps using the microphone.";
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:
                return "Microphone permission denied. Enable Microphone in Android App Settings.";
            case SpeechRecognizer.ERROR_SERVER:
                return "Speech server error. Try switching to Fast Offline mode.";
            case SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED:
            case SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE:
                return "Selected offline language pack not downloaded yet. Open Tools -> Offline Language Packs.";
            default:
                return "Speech recognition paused (code " + code + "). Retrying...";
        }
    }

    @Override
    protected void handleOnDestroy() {
        shouldKeepListening = false;
        mainHandler.removeCallbacks(restartRunnable);
        destroyRecognizerInternal();
        super.handleOnDestroy();
    }
}
`;

fs.writeFileSync(path.join(javaPkgDir, 'SemaSpeechPlugin.java'), semaSpeechPluginJava, 'utf8');
console.log('Generated native SemaSpeechPlugin.java');

// 4. Write MainActivity.java (Registers SemaSpeechPlugin + Native Android Safe-Area Insets Fix)
const mainActivityJava = `package et.sema.deafapp;

import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SemaSpeechPlugin.class);
        super.onCreate(savedInstanceState);

        // Keep screen awake while reading live class/meeting captions
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        // Native Safe-Area Fix: Prevents Android clock, battery, camera notch & gesture bar overlap
        View contentView = findViewById(android.R.id.content);
        if (contentView != null) {
            contentView.setBackgroundColor(Color.parseColor("#080D18"));
            ViewCompat.setOnApplyWindowInsetsListener(contentView, (view, windowInsets) -> {
                Insets bars = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
                );
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsetsCompat.CONSUMED;
            });
        }
    }
}
`;

fs.writeFileSync(path.join(javaPkgDir, 'MainActivity.java'), mainActivityJava, 'utf8');
console.log('Updated MainActivity.java with SemaSpeechPlugin + Safe-Area Insets Fix.');
