// The two playback engines behind the video player (videoPlayer.tsx). Both
// draw the video to fill their parent ("contain": the whole frame visible,
// black bars where the shapes differ) and are driven the same way, so the
// player's controls don't care which one is playing.
//
//  - SystemVideo: expo-video (AVPlayer on iOS, ExoPlayer on Android). Used
//    for everything the phone plays itself: best quality and battery.
//  - VlcVideo: expo-libvlc-player (VLCKit / libVLC). Used for the formats
//    the phone can't play (MKV, WebM, AVI, WMV, FLV… on iPhone; AVI, WMV…
//    on Android), and as a second try when the system player fails.
//
// Both keep the screen awake while playing, and go back to the start
// (paused) when the video ends.

import { LibVlcPlayerView, type LibVlcPlayerViewRef } from "expo-libvlc-player";
import { useEventListener } from "expo";
import { useVideoPlayer, type VideoPlayer, VideoView } from "expo-video";
import { type Ref, useEffect, useImperativeHandle, useRef } from "react";
import { Platform, StyleSheet } from "react-native";
import { extensionOf } from "./kind";

export type VideoEngine = "system" | "vlc";

/** What the player calls on whichever engine is playing. */
export type VideoEngineHandle = {
    play(): void;
    pause(): void;
    seekTo(seconds: number): void;
};

export type VideoEngineProps = {
    ref?: Ref<VideoEngineHandle>;
    /** Local file:// URI. */
    uri: string;
    /** 1 = normal speed. */
    rate: number;
    muted: boolean;
    /** Ready to play; `duration` in seconds. May be called more than once. */
    onReady: (duration: number) => void;
    /** Position and duration, in seconds, a few times a second while playing (and after a seek). */
    onTime: (position: number, duration: number) => void;
    onPlayingChange: (playing: boolean) => void;
    /** The engine can't play this file. */
    onError: (message: string) => void;
};

// Formats each phone's own player handles. Everything else goes to VLC.
const SYSTEM_FORMATS =
    Platform.OS === "ios"
        ? new Set(["mp4", "m4v", "mov", "qt", "3gp", "3g2"])
        : new Set(["mp4", "m4v", "mov", "qt", "3gp", "3g2", "mkv", "webm", "ts", "m2ts", "mts", "mpg", "mpeg", "flv"]);

/** The engine to try first for a file. */
export function engineFor(fileName: string): VideoEngine {
    return SYSTEM_FORMATS.has(extensionOf(fileName)) ? "system" : "vlc";
}

// --- System player (expo-video) ----------------------------------------------

// expo-video is configured by assigning properties; kept out of the component
// so the React Compiler doesn't treat it as mutating a hook's value.
function configure(p: VideoPlayer, settings: { rate?: number; muted?: boolean; time?: number }) {
    if (settings.rate !== undefined) p.playbackRate = settings.rate;
    if (settings.muted !== undefined) p.muted = settings.muted;
    if (settings.time !== undefined) p.currentTime = settings.time;
}

export function SystemVideo({ ref, uri, rate, muted, onReady, onTime, onPlayingChange, onError }: VideoEngineProps) {
    const player = useVideoPlayer(uri, (p) => {
        p.timeUpdateEventInterval = 0.25;
        p.preservesPitch = true; // faster doesn't mean higher
        p.play();
    });

    useEffect(() => configure(player, { rate }), [player, rate]);
    useEffect(() => configure(player, { muted }), [player, muted]);

    useImperativeHandle(
        ref,
        () => ({
            play: () => player.play(),
            pause: () => player.pause(),
            seekTo: (seconds) => {
                configure(player, { time: seconds });
                onTime(seconds, player.duration);
            },
        }),
        [player, onTime],
    );

    useEventListener(player, "timeUpdate", ({ currentTime }) => onTime(currentTime, player.duration));
    useEventListener(player, "playingChange", ({ isPlaying }) => onPlayingChange(isPlaying));
    useEventListener(player, "playToEnd", () => {
        // Back to the start, paused.
        player.pause();
        configure(player, { time: 0 });
        onTime(0, player.duration);
    });
    useEventListener(player, "statusChange", ({ status, error }) => {
        if (status === "error") onError(error?.message ?? "This video can't be played on this phone.");
        else if (status === "readyToPlay") onReady(player.duration);
    });
    // Already ready before the listener was attached.
    useEffect(() => {
        if (player.status === "readyToPlay") onReady(player.duration);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [player]);

    return <VideoView player={player} style={StyleSheet.absoluteFill} contentFit="contain" nativeControls={false} />;
}

// --- VLC (expo-libvlc-player) ------------------------------------------------

export function VlcVideo({ ref, uri, rate, muted, onReady, onTime, onPlayingChange, onError }: VideoEngineProps) {
    const vlc = useRef<LibVlcPlayerViewRef>(null);
    /** Seconds; VLC tells it once playback starts. */
    const duration = useRef(0);

    useImperativeHandle(
        ref,
        () => ({
            play: () => {
                vlc.current?.play().catch(() => {});
            },
            pause: () => {
                vlc.current?.pause().catch(() => {});
            },
            seekTo: (seconds) => {
                vlc.current?.seek(Math.round(seconds * 1000), "time").catch(() => {});
                onTime(seconds, duration.current);
            },
        }),
        [onTime],
    );

    return (
        <LibVlcPlayerView
            ref={vlc}
            source={uri}
            rate={rate}
            mute={muted}
            autoplay
            contentFit="contain"
            style={StyleSheet.absoluteFill}
            onFirstPlay={(info) => {
                duration.current = info.media.length / 1000;
                onReady(duration.current);
            }}
            onTimeChanged={({ value }) => onTime(value / 1000, duration.current)}
            onPlaying={() => onPlayingChange(true)}
            onPaused={() => onPlayingChange(false)}
            // Played to the end (or stopped): VLC is back at the start; play() starts over.
            onStopped={() => {
                onPlayingChange(false);
                onTime(0, duration.current);
            }}
            onEncounteredError={({ message }) => onError(message || "This video can't be played on this phone.")}
        />
    );
}
