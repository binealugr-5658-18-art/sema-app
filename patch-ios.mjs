import fs from 'node:fs';
import path from 'node:path';

// 1. Ensure www/index.html exists
const wwwDir = path.resolve('www');
const wwwIndex = path.join(wwwDir, 'index.html');
fs.mkdirSync(wwwDir, { recursive: true });

for (const candidate of [
  path.join(wwwDir, 'sema.html'),
  path.resolve('sema.html'),
  path.resolve('index.html'),
]) {
  if (!fs.existsSync(wwwIndex) && fs.existsSync(candidate)) {
    fs.copyFileSync(candidate, wwwIndex);
    console.log(`Copied ${candidate} -> www/index.html`);
    break;
  }
}

// 2. Normalize any uploaded icon inside assets/ -> assets/logo.(png|jpg)
const assetsDir = path.resolve('assets');
if (fs.existsSync(assetsDir)) {
  const files = fs.readdirSync(assetsDir).filter((f) => /\.(png|jpe?g)$/i.test(f));
  const hasLogo = files.some((f) => /^logo\.(png|jpe?g)$/i.test(f));
  if (!hasLogo && files.length > 0) {
    const src = path.join(assetsDir, files[0]);
    const ext = path.extname(files[0]).toLowerCase() === '.png' ? '.png' : '.jpg';
    const dest = path.join(assetsDir, `logo${ext}`);
    fs.copyFileSync(src, dest);
    console.log(`Normalized app icon: assets/${files[0]} -> assets/logo${ext}`);
  }
}

const iosAppDir = path.resolve('ios/App/App');
if (!fs.existsSync(iosAppDir)) {
  console.log('iOS folder not created yet. Run "npx cap add ios" first.');
  process.exit(0);
}

// 3. Patch Info.plist with required iOS Microphone & Speech Recognition descriptions
const plistPath = path.join(iosAppDir, 'Info.plist');
let plist = fs.readFileSync(plistPath, 'utf8');

const plistEntries = [
  [
    'NSMicrophoneUsageDescription',
    'Sema needs microphone access for live speech-to-text captions and the offline Sound Radar.',
  ],
  [
    'NSSpeechRecognitionUsageDescription',
    'Sema uses Speech Recognition to transcribe spoken words into live readable captions.',
  ],
];

for (const [key, desc] of plistEntries) {
  if (!plist.includes(`<key>${key}</key>`)) {
    plist = plist.replace(
      /<\/dict>\s*<\/plist>\s*$/,
      `\t<key>${key}</key>\n\t<string>${desc}</string>\n</dict>\n</plist>\n`
    );
  }
}
fs.writeFileSync(plistPath, plist, 'utf8');
console.log('Patched iOS Info.plist with Microphone & Speech Recognition usage strings.');

// 4. Append SemaViewController + native SemaSpeechPlugin into AppDelegate.swift
// (Compiles automatically inside Xcode target without risky project.pbxproj edits)
const appDelegatePath = path.join(iosAppDir, 'AppDelegate.swift');
let appDelegate = fs.readFileSync(appDelegatePath, 'utf8');

if (!appDelegate.includes('import AVFoundation')) {
  appDelegate = `import AVFoundation\nimport Speech\n` + appDelegate;
}

const swiftAddon = `
// MARK: - Sema Native View Controller & Speech Plugin

@objc(SemaViewController)
public class SemaViewController: CAPBridgeViewController {
    public override func viewDidLoad() {
        super.viewDidLoad()
        UIApplication.shared.isIdleTimerDisabled = true
        let bg = UIColor(red: 8.0 / 255.0, green: 13.0 / 255.0, blue: 24.0 / 255.0, alpha: 1.0)
        view.backgroundColor = bg
        webView?.backgroundColor = bg
        webView?.isOpaque = false
    }

    public override func capacitorDidLoad() {
        bridge?.registerPluginInstance(SemaSpeechPlugin())
    }
}

@objc(SemaSpeechPlugin)
public class SemaSpeechPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SemaSpeechPlugin"
    public let jsName = "SemaSpeech"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "available", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openOfflineSpeechSettings", returnType: CAPPluginReturnPromise)
    ]

    private let audioEngine = AVAudioEngine()
    private var speechRecognizer: SFSpeechRecognizer?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?

    private var shouldKeepListening = false
    private var continuous = true
    private var preferOffline = false
    private var partialResults = true
    private var currentLanguage = "en-US"
    private var lastRmsEmitTime: TimeInterval = 0
    private var restartWorkItem: DispatchWorkItem?

    @objc func available(_ call: CAPPluginCall) {
        let lang = call.getString("language") ?? "en-US"
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: lang)) ?? SFSpeechRecognizer()
        let isAvail = recognizer?.isAvailable ?? false
        let onDevice = recognizer?.supportsOnDeviceRecognition ?? false
        call.resolve([
            "available": isAvail,
            "onDeviceAvailable": onDevice
        ])
    }

    @objc public override func requestPermissions(_ call: CAPPluginCall) {
        requestMicAndSpeechPermissions { micGranted, speechGranted in
            call.resolve([
                "microphone": micGranted ? "granted" : "denied",
                "speech": speechGranted ? "granted" : "denied"
            ])
        }
    }

    @objc func start(_ call: CAPPluginCall) {
        currentLanguage = call.getString("language") ?? "en-US"
        preferOffline = call.getBool("preferOffline") ?? false
        partialResults = call.getBool("partialResults") ?? true
        continuous = call.getBool("continuous") ?? true

        requestMicAndSpeechPermissions { [weak self] micGranted, speechGranted in
            guard let self = self else { return }
            guard micGranted && speechGranted else {
                call.reject("Microphone and Speech Recognition permissions are required for live captions.")
                return
            }

            guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: self.currentLanguage)) else {
                self.notifyListeners("error", data: [
                    "code": -2,
                    "message": "Apple iOS native speech does not support \\(self.currentLanguage). Use English or enable AI Bilingual Turbo in Tools for Amharic."
                ])
                call.reject("Language \\(self.currentLanguage) is not supported by Apple Speech Recognition.")
                return
            }

            if !recognizer.isAvailable {
                call.reject("Speech recognition service is currently unavailable on this iPhone.")
                return
            }

            self.shouldKeepListening = true
            DispatchQueue.main.async {
                self.startListeningInternal()
                call.resolve([
                    "started": true,
                    "language": self.currentLanguage,
                    "preferOffline": self.preferOffline
                ])
            }
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        shouldKeepListening = false
        DispatchQueue.main.async {
            self.restartWorkItem?.cancel()
            self.stopInternal()
            self.emitState("stopped")
            call.resolve(["stopped": true])
        }
    }

    @objc func openOfflineSpeechSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let url = URL(string: UIApplication.openSettingsURLString) else {
                call.resolve(["opened": false])
                return
            }
            UIApplication.shared.open(url, options: [:]) { opened in
                call.resolve(["opened": opened])
            }
        }
    }

    private func requestMicAndSpeechPermissions(completion: @escaping (Bool, Bool) -> Void) {
        let finishSpeechCheck: (Bool) -> Void = { micGranted in
            SFSpeechRecognizer.requestAuthorization { authStatus in
                DispatchQueue.main.async {
                    completion(micGranted, authStatus == .authorized)
                }
            }
        }

        if #available(iOS 17.0, *) {
            AVAudioApplication.requestRecordPermission { micGranted in
                finishSpeechCheck(micGranted)
            }
        } else {
            AVAudioSession.sharedInstance().requestRecordPermission { micGranted in
                finishSpeechCheck(micGranted)
            }
        }
    }

    private func startListeningInternal() {
        guard shouldKeepListening else { return }
        restartWorkItem?.cancel()
        stopInternal()

        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: currentLanguage)), recognizer.isAvailable else {
            emitState("stopped")
            return
        }
        speechRecognizer = recognizer

        do {
            let audioSession = AVAudioSession.sharedInstance()
            try audioSession.setCategory(.record, mode: .measurement, options: .duckOthers)
            try audioSession.setActive(true, options: .notifyOthersOnDeactivation)

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = partialResults
            if preferOffline && recognizer.supportsOnDeviceRecognition {
                request.requiresOnDeviceRecognition = true
            }
            recognitionRequest = request

            let inputNode = audioEngine.inputNode
            inputNode.removeTap(onBus: 0)
            let recordingFormat = inputNode.outputFormat(forBus: 0)
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: recordingFormat) { [weak self] buffer, _ in
                self?.recognitionRequest?.append(buffer)
                self?.emitAudioLevel(from: buffer)
            }

            audioEngine.prepare()
            try audioEngine.start()
            emitState("started")

            recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
                guard let self = self else { return }

                if let result = result {
                    let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !text.isEmpty {
                        let payload: [String: Any] = ["text": text, "matches": [text]]
                        if result.isFinal {
                            self.notifyListeners("finalResults", data: payload)
                            if self.continuous && self.shouldKeepListening {
                                self.scheduleRestart(delay: 0.25)
                            } else {
                                self.shouldKeepListening = false
                                self.stopInternal()
                                self.emitState("stopped")
                            }
                        } else {
                            self.notifyListeners("partialResults", data: payload)
                        }
                    }
                }

                if let error = error {
                    guard self.shouldKeepListening else { return }
                    let nsErr = error as NSError
                    // Common iOS silence/cancel codes during continuous listening: restart smoothly
                    if self.continuous && (nsErr.code == 1110 || nsErr.code == 216 || nsErr.code == 203 || nsErr.code == 301) {
                        self.scheduleRestart(delay: 0.35)
                        return
                    }
                    self.notifyListeners("error", data: [
                        "code": nsErr.code,
                        "message": error.localizedDescription
                    ])
                    if self.continuous {
                        self.scheduleRestart(delay: 1.0)
                    } else {
                        self.shouldKeepListening = false
                        self.stopInternal()
                        self.emitState("stopped")
                    }
                }
            }
        } catch {
            notifyListeners("error", data: [
                "code": -1,
                "message": error.localizedDescription
            ])
            shouldKeepListening = false
            stopInternal()
            emitState("stopped")
        }
    }

    private func emitAudioLevel(from buffer: AVAudioPCMBuffer) {
        let now = Date().timeIntervalSince1970
        if now - lastRmsEmitTime < 0.075 { return }
        lastRmsEmitTime = now

        guard let channelData = buffer.floatChannelData?[0] else { return }
        let frameCount = Int(buffer.frameLength)
        guard frameCount > 0 else { return }

        var sum: Float = 0
        for i in 0..<frameCount {
            let sample = channelData[i]
            sum += sample * sample
        }
        let rms = sqrt(sum / Float(frameCount))
        let rmsdB = 20.0 * log10(max(rms, 0.00001))
        let level = max(0.0, min(1.0, (rmsdB + 50.0) / 45.0))

        notifyListeners("audioLevel", data: [
            "level": level,
            "rms": rmsdB
        ])
    }

    private func scheduleRestart(delay: TimeInterval) {
        restartWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            self?.startListeningInternal()
        }
        restartWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
    }

    private func stopInternal() {
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        audioEngine.inputNode.removeTap(onBus: 0)
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
    }

    private func emitState(_ status: String) {
        notifyListeners("listeningState", data: ["status": status])
    }
}
`;

if (!appDelegate.includes('class SemaSpeechPlugin')) {
  appDelegate = appDelegate.trimEnd() + '\n' + swiftAddon;
  fs.writeFileSync(appDelegatePath, appDelegate, 'utf8');
  console.log('Injected SemaViewController and SemaSpeechPlugin into AppDelegate.swift');
}

// 5. Wire SemaViewController for both Capacitor 8.5+ (SceneDelegate) and Capacitor 8.0-8.4 (Main.storyboard)
const sceneDelegatePath = path.join(iosAppDir, 'SceneDelegate.swift');
if (fs.existsSync(sceneDelegatePath)) {
  let sceneDelegate = fs.readFileSync(sceneDelegatePath, 'utf8');
  if (sceneDelegate.includes('CAPBridgeViewController()')) {
    sceneDelegate = sceneDelegate.replaceAll('CAPBridgeViewController()', 'SemaViewController()');
    fs.writeFileSync(sceneDelegatePath, sceneDelegate, 'utf8');
    console.log('Wired SemaViewController in SceneDelegate.swift');
  }
}

const capViewPath = path.join(iosAppDir, 'CapacitorView.swift');
if (fs.existsSync(capViewPath)) {
  let capView = fs.readFileSync(capViewPath, 'utf8');
  if (capView.includes('CAPBridgeViewController()')) {
    capView = capView.replaceAll('CAPBridgeViewController()', 'SemaViewController()');
    fs.writeFileSync(capViewPath, capView, 'utf8');
    console.log('Wired SemaViewController in CapacitorView.swift');
  }
}

const storyboardPath = path.join(iosAppDir, 'Base.lproj/Main.storyboard');
if (fs.existsSync(storyboardPath)) {
  let storyboard = fs.readFileSync(storyboardPath, 'utf8');
  if (storyboard.includes('customClass="CAPBridgeViewController"')) {
    storyboard = storyboard.replace(
      /customClass="CAPBridgeViewController"(\s+customModule="Capacitor")?/g,
      'customClass="SemaViewController" customModule="App" customModuleProvider="target"'
    );
    fs.writeFileSync(storyboardPath, storyboard, 'utf8');
    console.log('Wired SemaViewController in Main.storyboard');
  }
}
