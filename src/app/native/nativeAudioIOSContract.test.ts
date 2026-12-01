import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const readIOS = (file: string) =>
  readFileSync(new URL(`../../../ios/App/${file}`, import.meta.url), 'utf8');
const plugin = readIOS('App/MindRoomAudioPlugin.swift');
const capture = readIOS('App/MindRoomAudioCapture.swift');
const speech = readIOS('App/MindRoomSpeechTranscriber.swift');

const section = (source: string, pattern: RegExp) => {
  const content = source.match(pattern)?.[1];
  if (!content) throw new Error(`Missing iOS contract section ${pattern.source}`);
  return content;
};

describe('MindRoomAudio iOS contract', () => {
  it('uses only built-in priority with A2DP output, then restores the previous audio session', () => {
    expect(plugin).toMatch(
      /guard call.getString\("priority"\) == "builtIn" else \{\s*return call.reject\([^\n]*"INVALID_PRIORITY"\)/
    );
    expect(plugin + capture).not.toMatch(
      /\.system\b|\.allowBluetooth\b|\.allowBluetoothHFP\b|\.defaultToSpeaker\b/
    );
    expect(capture).toMatch(
      /session\.category, session\.mode, session\.categoryOptions[\s\S]*?setCategory\(\.playAndRecord, mode: \.default, options: \[\.allowBluetoothA2DP\]\)[\s\S]*?previous = settings/
    );
    expect(capture).toMatch(
      /setPreferredInput\(builtInInput\(session\)\)[\s\S]*?setActive\(true\)[\s\S]*?setPreferredInput\(builtIn\)/
    );
    expect(capture).toMatch(
      /session\.availableInputs\?\.first\(where: \{ \$0\.portType == \.builtInMic \}\)/
    );
    expect(capture).toMatch(
      /guard let \(category, mode, options\) = previous[\s\S]*?setPreferredInput\(nil\)[\s\S]*?setCategory\(category, mode: mode, options: options\)[\s\S]*?setActive\(false, options: \.notifyOthersOnDeactivation\)/
    );
    expect(capture).toContain(
      '[.newDeviceAvailable, .oldDeviceUnavailable, .override].contains(reason)'
    );
    expect(capture).not.toContain('.categoryChange');
  });

  it('releases the engine, tap and audio session on pause without finalizing the writer', () => {
    const pause = section(plugin, /func pauseVoiceRecording([\s\S]*?)func resumeVoiceRecording/);
    expect(pause).toMatch(
      /removeTap\(drain: true\)\s*self\.audioSession\.releaseAudioSession\(\)/
    );
    expect(pause).not.toMatch(/finishVoice|finishWriting|cancelWriting|samplesWritten/);
    expect(capture).toMatch(/var paused: Bool \{ converter == nil \}/);
    expect(capture).toMatch(
      /self\.converter = nil\s*engine\.stop\(\)\s*engine\.inputNode\.removeTap\(onBus: 0\)\s*if drain \{ try convert\(/
    );
    expect(plugin).toMatch(
      /observe\(\.AVAudioEngineConfigurationChange\)[\s\S]*?!capture\.paused[\s\S]*?else \{ return \}[\s\S]*?try capture\.startTap\(\)/
    );
    expect(plugin.match(/try capture\.startTap\(\)/g)).toHaveLength(3);
    expect(capture).not.toContain('outputFormat(forBus: 0)');
    expect(capture).toMatch(
      /input\.inputFormat\(forBus: 0\)\s*guard format\.sampleRate > 0, format\.channelCount > 0[\s\S]*?AVAudioConverter\(from: format, to: target\)[\s\S]*?installTap\([^\n]*format: format[\s\S]*?try engine\.start\(\)/
    );
  });

  it('reacquires the built-in mic on resume and emits an interruption if it fails', () => {
    const resume = section(plugin, /func resumeVoiceRecording([\s\S]*?)func stopVoiceRecording/);
    expect(resume).toMatch(
      /if capture\.paused \{\s*try self\.audioSession\.acquireBuiltIn\(\)\s*try capture\.startTap\(\)/
    );
    expect(resume).toMatch(
      /catch \{[^}]*?self\.interruptCapture\(drain: false\)\s*\}\s*call\.resolve\(\)/
    );
    expect(resume).not.toMatch(/rejectCapture|cancel/);
    expect(plugin).toContain('if capture.voice != nil { finishVoice(capture, drain: drain) }');
    expect(plugin).toMatch(/voice\.finish[\s\S]*?else \{ self\.emit\("voiceInterrupted"/);
    expect(capture).toMatch(
      /guard samplesWritten > 0[\s\S]*?input\.markAsFinished\(\)\s*writer\.finishWriting/
    );
  });

  it('emits no header-only chunk and prepends the header only to the first media segment', () => {
    expect(capture).toMatch(
      /case \.initialization:[\s\S]*?initializationSegment = data\s*return nil/
    );
    expect(capture).toMatch(
      /case \.separable:\s*guard !data\.isEmpty[\s\S]*?let header = initializationSegment else \{ return data \}\s*initializationSegment = nil\s*return header \+ data/
    );
    expect(plugin).toMatch(
      /let chunk = voice\.acceptSegment\(data, type: segmentType\) else \{ return \}\s*self\.emit\("voiceChunk"/
    );
  });

  it('interrupts on writer backpressure or append failure without skipping samples', () => {
    expect(capture).toMatch(
      /guard input\.isReadyForMoreMediaData else \{ throw MindRoomCaptureError\.writer \}/
    );
    expect(capture).toMatch(/input\.append\(sample\) else \{ throw [^\n]+\}\s*samplesWritten \+=/);
    expect(capture).toMatch(
      /try self\.convert\(with: converter, input: copy\) \}\s*catch \{ self\.onTapFailure\(\) \}/
    );
    expect(plugin).toContain(
      'onTapFailure: { [weak self] in self?.interruptCapture(drain: false) }'
    );
  });

  it('can cancel a finishing writer without its old completion clearing a newer slot', () => {
    expect(plugin).toContain('cancelling || !capture.finishing');
    expect(plugin).toMatch(
      /withCapture\(call, voice: voice, cancelling: true\)[\s\S]*?self\.capture = nil\s*audioSession\.releaseAudioSession\(\)\s*capture\.voice\?\.writer\.cancelWriting\(\)/
    );
    expect(plugin).toMatch(
      /voice\.finish[\s\S]*?guard let self, self\.capture === capture else \{ return \}/
    );
  });

  it('throttles native voice levels to at most ten bridge events per second', () => {
    expect(capture).toContain('let levelInterval: TimeInterval = 0.1');
    expect(capture).toMatch(
      /ProcessInfo\.processInfo\.systemUptime\s*guard now - lastLevelAt >= Self\.levelInterval else \{ return \}\s*lastLevelAt = now\s*emit\("voiceLevel"/
    );
  });

  it('gates newer Apple APIs while never requesting a speech authorization prompt', () => {
    expect(capture).toMatch(
      /if #available\(iOS 17\.0, \*\) \{\s*AVAudioApplication\.requestRecordPermission[\s\S]*?AVAudioSession\.sharedInstance\(\)\.requestRecordPermission/
    );
    expect(speech).toMatch(/#if canImport\(Speech\)\s*if #available\(iOS 26\.0, \*\)/);
    expect(speech).toMatch(
      /#if canImport\(Speech\)[\s\S]*?@available\(iOS 26\.0, \*\)\s*actor MindRoomSpeechTranscriber/
    );
    expect(plugin + speech).not.toMatch(/SFSpeechRecognizer\s*\.\s*requestAuthorization/);
    expect(readIOS('App/Info.plist')).not.toContain('NSSpeechRecognitionUsageDescription');
  });

  it('invalidates old microphone starts and transcription work when the WebView or its scene exits', () => {
    expect(plugin).toMatch(
      /for name in \[Notification\.Name\.capacitorWebViewNavigationStarted, \.capacitorWebViewTerminated\] \{\s*observe\(name\) \{ plugin, note in\s*if note\.object as AnyObject\? === plugin\.webView \{\s*plugin\.navigationStarted\(\)\s*\}\s*\}\s*\}/
    );
    expect(plugin).toMatch(
      /observe\(UIApplication\.willTerminateNotification\) \{ plugin, _ in\s*plugin\.navigationStarted\(\)\s*\}/
    );
    const disconnect = section(
      plugin,
      /forName: UIScene\.didDisconnectNotification, object: nil, queue: \.main\s*\) \{ \[weak self\] note in([\s\S]*?)\n {8}\}\)/
    );
    expect(disconnect).toMatch(
      /MainActor\.assumeIsolated \{\s*guard let self, let scene = note\.object as\? UIScene else \{ return \}\s*let owner = self\.bridge\?\.viewController\?\.viewIfLoaded\?\.window\?\.windowScene\s*guard owner == nil \|\| owner === scene else \{ return \}\s*self\.audioQueue\.async \{ self\.navigationStarted\(\) \}/
    );
    expect(plugin).not.toContain('didEnterBackgroundNotification');
    expect(plugin).toMatch(
      /deinit \{\s*observers\.forEach\(NotificationCenter\.default\.removeObserver\)\s*audioQueue\.async \{ \[capture, audioSession\] in\s*if let capture, !capture\.finishing \{\s*try\? capture\.removeTap\(drain: false\)\s*capture\.voice\?\.writer\.cancelWriting\(\)\s*\}\s*audioSession\.releaseAudioSession\(\)/
    );
    expect(plugin).toMatch(
      /navigationEpoch \+= 1\s*interruptCapture\(\)\s*transcriptions\.values\.forEach \{ \$0\.cancel\(\) \}/
    );
    expect(plugin).toContain('self.navigationEpoch == epoch, self.pendingStart === call');
  });

  it('registers the plugin and puts all native audio sources in the App group and target', () => {
    expect(readIOS('App/MindRoomBridgeViewController.swift')).toMatch(
      /func capacitorDidLoad\(\)[\s\S]*?registerPluginInstance\(MindRoomAudioPlugin\(\)\)/
    );
    const project = readIOS('App.xcodeproj/project.pbxproj');
    const appGroup = section(project, /\/\* App \*\/ = \{\s*isa = PBXGroup;([\s\S]*?)\n\t\t\};/);
    const appTarget = section(
      project,
      /\/\* App \*\/ = \{\s*isa = PBXNativeTarget;([\s\S]*?)\n\t\t\};/
    );
    const sourcesID = section(appTarget, /([A-F0-9]+) \/\* Sources \*\//);
    const appSources = section(
      project,
      new RegExp(
        `${sourcesID} /\\* Sources \\*/ = \\{\\s*isa = PBXSourcesBuildPhase;([\\s\\S]*?)\\n\\t\\t\\};`
      )
    );
    for (const name of [
      'MindRoomAudioPlugin.swift',
      'MindRoomAudioCapture.swift',
      'MindRoomSpeechTranscriber.swift',
    ]) {
      const ref = section(
        project,
        new RegExp(`([A-F0-9]+) /\\* ${name} \\*/ = \\{isa = PBXFileReference;`)
      );
      const build = section(
        project,
        new RegExp(
          `([A-F0-9]+) /\\* ${name} in Sources \\*/ = \\{isa = PBXBuildFile; fileRef = ${ref} `
        )
      );
      expect(appGroup).toContain(`${ref} /* ${name} */`);
      expect(appSources).toContain(`${build} /* ${name} in Sources */`);
    }
  });
});
