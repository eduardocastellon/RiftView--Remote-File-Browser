// The video player: every video file opened in the preview page (filePrev.tsx)
// plays here: MP4, M4V, MOV, MKV, WebM, AVI, WMV, FLV…
//
// The video fills the screen ("contain": always the whole frame), with the
// app's own controls over it: volume on / mute, fullscreen (turns the phone to
// landscape; minimize turns it back to portrait), play / pause, title,
// playback speed (0.5x…10x) and a progress slider with elapsed / remaining
// time. While playing, the controls (and the page header) fade out after a
// few seconds; tap the video to bring them back. Paused, they stay.
//
// Playback runs on the phone's own player when it can, VLC otherwise
// (videoEngines.tsx). If the phone's player fails, VLC gets a try before the
// preview gives up.

import * as ScreenOrientation from "expo-screen-orientation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, TouchableOpacity, View, type ViewInstance } from "react-native";
import Animated, { useAnimatedStyle, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Path, Rect } from "react-native-svg";
import { useFontSize } from "../../hooks/font-size";
import { Slider } from "../slider";
import { Text } from "../themed";
import { type MenuAnchor, PlaybackSpeedMenu } from "./playbackSpeedMenu";
import { formatTime, withoutExtension } from "./time";
import { engineFor, SystemVideo, type VideoEngine, type VideoEngineHandle, VlcVideo } from "./videoEngines";

const PLAY_SIZE = 45;
/** The controls fade out this long after the last touch while playing. */
const HIDE_AFTER_MS = 3000;
/** The page behind a video is always black, so the controls are always white. */
const FG = "white";
const FG_FAINT = "rgba(255,255,255,0.35)";

type VideoPlayerProps = {
    /** Local file:// URI of the downloaded video. */
    uri: string;
    /** Shown as the title. */
    fileName: string;
    /** Ready to play (filePrev.tsx keeps its loading screen up until then). */
    onReady?: () => void;
    /** The file can't be played on this phone. */
    onError: (message: string) => void;
    /** The page header should hide (controls hidden, or fullscreen) or come back. */
    onHeaderHiddenChange?: (hidden: boolean) => void;
};

export default function VideoPlayer({ uri, fileName, onReady, onError, onHeaderHiddenChange }: VideoPlayerProps) {
    const font_size = useFontSize();
    const insets = useSafeAreaInsets();

    // --- Engine ---------------------------------------------------------------
    // The phone's player when it handles the format; VLC otherwise, or after
    // the phone's player failed.
    const [engine, setEngine] = useState<VideoEngine>(() => engineFor(fileName));
    const player = useRef<VideoEngineHandle>(null);

    // --- Playback state (from the engine) -------------------------------------
    const [loaded, setLoaded] = useState(false);
    const [duration, setDuration] = useState(0);
    const [position, setPosition] = useState(0);
    const [playing, setPlaying] = useState(false);
    /** Where the user is dragging the progress slider (null when not dragging). */
    const [scrubbing, setScrubbing] = useState<number | null>(null);

    const [volumeOn, setVolumeOn] = useState<boolean>(true);
    const [fullscreenOn, setFullscreenOn] = useState<boolean>(false);

    const [playbackMenu, setPlaybackMenu] = useState<boolean>(false);
    // Note: playback speed can only be these numbers: 0.5, 1, 1.25, 1.5, 2, 4, 8, 10
    const [playbackSpeed, setPlaybackSpeed] = useState<number>(1);
    // Where the speed button is on screen, so the menu opens right above it.
    const speedButton = useRef<ViewInstance>(null);
    const [speedAnchor, setSpeedAnchor] = useState<MenuAnchor | null>(null);

    // --- Engine callbacks -----------------------------------------------------
    const handleReady = useCallback(
        (length: number) => {
            if (length > 0) setDuration(length);
            setLoaded(true);
            onReady?.();
        },
        [onReady],
    );
    const handleTime = useCallback((pos: number, length: number) => {
        setPosition(pos);
        if (length > 0) setDuration(length);
    }, []);
    const handleError = useCallback(
        (message: string) => {
            // The phone's player couldn't do it: let VLC try before giving up.
            if (engine === "system") setEngine("vlc");
            else onError(message || "This video can't be played on this phone.");
        },
        [engine, onError],
    );

    // --- Auto-hiding controls -------------------------------------------------
    const [controlsShown, setControlsShown] = useState(true);
    /** Bumped on every touch on the controls: restarts the hide timer. */
    const [touches, setTouches] = useState(0);
    const poke = useCallback(() => {
        setControlsShown(true);
        setTouches((n) => n + 1);
    }, []);
    // Paused, finished, dragging the slider or picking a speed: they stay.
    const controlsVisible = controlsShown || !playing || scrubbing !== null || playbackMenu;
    useEffect(() => {
        if (!controlsVisible || !playing || scrubbing !== null || playbackMenu) return;
        const timer = setTimeout(() => setControlsShown(false), HIDE_AFTER_MS);
        return () => clearTimeout(timer);
    }, [controlsVisible, playing, scrubbing, playbackMenu, touches]);

    const controlsStyle = useAnimatedStyle(() => ({
        opacity: withTiming(controlsVisible ? 1 : 0, { duration: 200 }),
    }));

    // The header goes with the controls, and stays away in fullscreen.
    const headerHidden = fullscreenOn || !controlsVisible;
    useEffect(() => {
        onHeaderHiddenChange?.(headerHidden);
    }, [headerHidden, onHeaderHiddenChange]);

    // --- Fullscreen: landscape while on, portrait again when off or closed ----
    useEffect(() => {
        ScreenOrientation.lockAsync(
            fullscreenOn ? ScreenOrientation.OrientationLock.LANDSCAPE : ScreenOrientation.OrientationLock.PORTRAIT_UP,
        ).catch(() => {});
    }, [fullscreenOn]);
    useEffect(
        () => () => {
            ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(() => {});
        },
        [],
    );

    // --- Controls ---------------------------------------------------------------
    function togglePlay() {
        poke();
        if (!loaded) return;
        setPlaying(!playing); // the engine confirms it
        if (playing) player.current?.pause();
        else player.current?.play();
    }

    function openPlaybackMenu() {
        poke();
        speedButton.current?.measureInWindow((x, y, width, height) => {
            setSpeedAnchor({ x, y, width, height });
            setPlaybackMenu(true);
        });
    }

    const shown = scrubbing ?? position;
    const Engine = engine === "system" ? SystemVideo : VlcVideo;

    return (
        <View style={styles.content}>
            {/* Video goes here, width: expand to fit screen. Its max size should still have all its dimentions fit insize the screen */}
            <Engine
                key={engine}
                ref={player}
                uri={uri}
                rate={playbackSpeed}
                muted={!volumeOn}
                onReady={handleReady}
                onTime={handleTime}
                onPlayingChange={setPlaying}
                onError={handleError}
            />

            {/* Tap the video: show the controls, or hide them again. */}
            <Pressable
                style={StyleSheet.absoluteFill}
                onPress={() => (controlsVisible && playing ? setControlsShown(false) : poke())}
                accessibilityLabel={controlsVisible ? "Hide controls" : "Show controls"}
            />

            <Animated.View
                style={[StyleSheet.absoluteFill, styles.overlay, controlsStyle]}
                pointerEvents={controlsVisible ? "box-none" : "none"}
            >
                <View
                    style={[
                        styles.topControls,
                        {
                            // The header is gone in fullscreen: keep clear of the status bar / notch.
                            top: fullscreenOn ? insets.top : 0,
                            marginLeft: 20 + insets.left,
                            marginRight: 20 + insets.right,
                        },
                    ]}
                >
                    {/* volume toggle: on/off, default: on */}
                    <TouchableOpacity onPress={() => { poke(); setVolumeOn(!volumeOn); }} hitSlop={10}
                        accessibilityRole="button" accessibilityLabel={volumeOn ? "Mute" : "Unmute"}>
                        {volumeOn ? (
                            <Svg width={25} height={25} viewBox="0 0 24 24" color={FG} fill="none"
                                stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                                <Path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z" />
                                <Path d="M16 9a5 5 0 0 1 0 6" />
                                <Path d="M19.364 18.364a9 9 0 0 0 0-12.728" />
                            </Svg>
                        ) : (
                            <Svg width={25} height={25} viewBox="0 0 24 24" color={FG} fill="none"
                                stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                                <Path d="M16 9a5 5 0 0 1 .95 2.293" />
                                <Path d="M19.364 5.636a9 9 0 0 1 1.889 9.96" />
                                <Path d="m2 2 20 20" />
                                <Path d="m7 7-.587.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298V11" />
                                <Path d="M9.828 4.172A.686.686 0 0 1 11 4.657v.686" />
                            </Svg>
                        )}
                    </TouchableOpacity>

                    {/* Maximize: This button rotates the screen to landscape from portrait and allows a landscape video to maximize to full screen */}
                    <TouchableOpacity onPress={() => { poke(); setFullscreenOn(!fullscreenOn); }} hitSlop={10}
                        accessibilityRole="button" accessibilityLabel={fullscreenOn ? "Exit full screen" : "Full screen"}>
                        {!fullscreenOn ? (
                            <Svg width={25} height={25} viewBox="0 0 24 24" color={FG} fill="none"
                                stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                                <Path d="M15 3h6v6" />
                                <Path d="m21 3-7 7" />
                                <Path d="m3 21 7-7" />
                                <Path d="M9 21H3v-6" />
                            </Svg>
                        ) : (
                            <Svg width={25} height={25} viewBox="0 0 24 24" color={FG} fill="none"
                                stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                                <Path d="m14 10 7-7" />
                                <Path d="M20 10h-6V4" />
                                <Path d="m3 21 7-7" />
                                <Path d="M4 14h6v6" />
                            </Svg>
                        )}
                    </TouchableOpacity>
                </View>

                {/* Play / pause */}
                <TouchableOpacity style={styles.playButton} onPress={togglePlay}
                    accessibilityRole="button" accessibilityLabel={playing ? "Pause" : "Play"}>
                    {!playing ? (
                        <Svg width={PLAY_SIZE} height={PLAY_SIZE} viewBox="0 0 24 24" color={FG} fill="currentColor"
                            stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                            <Path d="M5,5c0-1.1.9-2,2-2,.4,0,.7,0,1,.3l12,7c1,.5,1.3,1.7.7,2.7-.1.3-.4.6-.7.7l-12,7c-.9.6-2.2.3-2.7-.7-.2-.3-.3-.6-.3-1V5Z" />
                        </Svg>
                    ) : (
                        <Svg width={PLAY_SIZE} height={PLAY_SIZE} viewBox="0 0 24 24" color={FG} fill="currentColor"
                            stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                            <Rect x="14" y="3" width="5" height="18" rx="1" ry="1" />
                            <Rect x="5" y="3" width="5" height="18" rx="1" ry="1" />
                        </Svg>
                    )}
                </TouchableOpacity>

                <View
                    style={[
                        styles.playerControls,
                        {
                            bottom: 5 + insets.bottom,
                            marginLeft: 20 + insets.left,
                            marginRight: 20 + insets.right,
                        },
                    ]}
                >
                    <View style={styles.labelContainer}>
                        <Text style={[styles.textHeader, styles.label, styles.title, { fontSize: font_size }]} numberOfLines={1}>
                            {withoutExtension(fileName)}
                        </Text>
                        {/* playback speed */}
                        <View ref={speedButton} collapsable={false}>
                            <TouchableOpacity onPress={openPlaybackMenu} hitSlop={10}
                                accessibilityRole="button" accessibilityLabel={`Playback speed ${playbackSpeed}x`}>
                                <Text style={[styles.label, { fontSize: font_size }]} numberOfLines={1}>{playbackSpeed}x</Text>
                            </TouchableOpacity>
                        </View>
                    </View>

                    {/* Progress slider: drag to scrub; the video seeks when the finger lifts. */}
                    <View style={styles.sliderContainer}>
                        <Slider
                            value={shown}
                            min={0}
                            max={Math.max(duration, 0.001)}
                            disabled={!loaded}
                            onSlidingStart={setScrubbing}
                            onValueChange={setScrubbing}
                            onSlidingComplete={(v) => {
                                setPosition(v);
                                setScrubbing(null);
                                poke();
                                player.current?.seekTo(v);
                            }}
                            colors={{ activeTrack: FG, inactiveTrack: FG_FAINT, thumb: FG }}
                        />
                        <View style={styles.progressMarkers}>
                            <Text style={[styles.label, { fontSize: font_size, fontVariant: ["tabular-nums"] }]}>
                                {formatTime(shown)}
                            </Text>
                            <Text style={[styles.label, { fontSize: font_size, fontVariant: ["tabular-nums"] }]}>
                                -{formatTime(Math.max(duration - shown, 0))}
                            </Text>
                        </View>
                    </View>
                </View>
            </Animated.View>

            {/* Playback Speed menu: opens above the speed button; picking a speed sets it and closes the menu. */}
            <PlaybackSpeedMenu
                visible={playbackMenu}
                anchor={speedAnchor}
                speed={playbackSpeed}
                onSelect={(speed) => {
                    setPlaybackSpeed(speed);
                    setPlaybackMenu(false);
                    poke();
                }}
                onClose={() => {
                    setPlaybackMenu(false);
                    poke();
                }}
            />
        </View>
    );
}

const styles = StyleSheet.create({
    content: {
        flex: 1,
        flexDirection: "column",
        justifyContent: "center",
        alignItems: "center",
        backgroundColor: "black",
    },
    // Holds every control over the video; fades as one.
    overlay: {
        justifyContent: "center",
        alignItems: "center",
    },
    playerControls: {
        //keep these commented out lines here. this is intentional
        // borderWidth: 1,
        // borderColor: "black",
        // borderRadius: 7,
        position: "absolute",
        bottom: 5,
        left: 0,
        right: 0,
        flexDirection: "column",
        marginRight: 20,
        marginLeft: 20,
        paddingLeft: 15,
        paddingRight: 15,
        paddingTop: 5,
        paddingBottom: 10,
        gap: 20,
    },
    textHeader: {
        // fontWeight: "bold",
    },
    // Long titles end in "…" instead of pushing the speed off screen.
    title: {
        flexShrink: 1,
    },
    label: {
        color: FG,
        // Readable over bright frames too.
        textShadowColor: "rgba(0,0,0,0.6)",
        textShadowRadius: 3,
    },
    labelContainer: {
        flexDirection: "row",
        justifyContent: "space-between",
        gap: 16,
    },
    sliderContainer: {
        flexDirection: "column",
    },
    progressMarkers: {
        flexDirection: "row",
        justifyContent: "space-between",
    },
    playButton: {
        position: "absolute",
    },
    topControls: {
        position: "absolute",
        left: 0,
        right: 0,
        top: 0,
        flexDirection: "row",
        marginRight: 20,
        marginLeft: 20,
        gap: 20,
        justifyContent: "space-between",
    },
});
