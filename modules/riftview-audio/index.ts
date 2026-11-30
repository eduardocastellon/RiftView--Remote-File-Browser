// Audio playback for the audio player (components/preview/audioPlayer.tsx).
//
// One player at a time: load() replaces whatever was loaded before.
//  - Speed and pitch change independently: setRate(2) plays twice as fast at
//    the same pitch; setPitch(12) plays an octave higher at the same speed.
//    iOS: AVAudioEngine + AVAudioUnitTimePitch. Android: Media3 ExoPlayer.
//  - getMetadata() reads the title, artist, album and embedded cover art.
//  - While playing, onAudioStatus fires about 4 times a second (and on every
//    play / pause / seek); onAudioEnded when the track finishes (it goes back
//    to the start, paused).
//
// Local files only (the app downloads first; the host speaks pinned HTTPS).
// Requires a development build (not available in Expo Go).

import { requireNativeModule, type EventSubscription } from "expo-modules-core";

export type AudioMetadata = {
    title?: string;
    artist?: string;
    album?: string;
    /** file:// URI of the embedded cover art, if the file has one. */
    artworkUri?: string;
};

export type AudioStatus = {
    /** Seconds. */
    position: number;
    /** Seconds; 0 if unknown. */
    duration: number;
    playing: boolean;
};

type RiftviewAudioNative = {
    getMetadata(uri: string): Promise<AudioMetadata>;
    load(uri: string): Promise<{ duration: number }>;
    play(): Promise<void>;
    pause(): Promise<void>;
    seekTo(seconds: number): Promise<void>;
    setRate(rate: number): Promise<void>;
    setPitch(semitones: number): Promise<void>;
    unload(): Promise<void>;
    addListener(event: "onAudioStatus", listener: (e: AudioStatus) => void): EventSubscription;
    addListener(event: "onAudioEnded", listener: () => void): EventSubscription;
};

const Native = requireNativeModule<RiftviewAudioNative>("RiftviewAudio");

/** Error code thrown by load() when the phone can't decode the file. */
export const AUDIO_UNSUPPORTED = "ERR_AUDIO_UNSUPPORTED";

export const getMetadata = (uri: string) => Native.getMetadata(uri);
/** Loads `uri` (paused at 0), replacing the previous track. Resolves once it's ready to play. */
export const load = (uri: string) => Native.load(uri);
export const play = () => Native.play();
export const pause = () => Native.pause();
export const seekTo = (seconds: number) => Native.seekTo(seconds);
/** 1 = normal. Kept across load(). */
export const setRate = (rate: number) => Native.setRate(rate);
/** Semitones, -24…24; 0 = original pitch. */
export const setPitch = (semitones: number) => Native.setPitch(semitones);
/** Stops and frees the player. */
export const unload = () => Native.unload();

export const onStatus = (listener: (e: AudioStatus) => void) => Native.addListener("onAudioStatus", listener);
export const onEnded = (listener: () => void) => Native.addListener("onAudioEnded", listener);
