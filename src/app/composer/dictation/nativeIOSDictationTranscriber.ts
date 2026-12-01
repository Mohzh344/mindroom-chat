import { transcribeNativeIOSAudio } from '../../native/nativeAudio';
import type { DictationTranscriber } from './dictationSession';

export const NATIVE_IOS_DICTATION_ORIGIN = 'native-ios://speech-analyzer';

export const createNativeIOSDictationTranscriber = (locale?: string): DictationTranscriber => ({
  refine: false,
  transcribe: (wav, _opts, signal) => transcribeNativeIOSAudio(wav, { locale, signal }),
});
