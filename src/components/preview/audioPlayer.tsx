// The audio player: every audio file opened in the preview page (filePrev.tsx)
// plays here. Video files have their own viewer (previewers.tsx).
//
// Shows the track's embedded cover art (or the host's preview of it, or a
// placeholder), title and artist from the file's tags (the file name if
// there are none), a progress slider with elapsed / remaining time,
// play / pause, playback speed (0.5x…10x) and pitch (±24 semitones; the note
// button shows the pitch slider). Speed and pitch are independent: faster
// doesn't mean higher. Playback is native (modules/riftview-audio) and stops
// when the player closes.

import { Image } from "expo-image";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { useEffect, useRef, useState } from "react";
import { StyleSheet, TouchableOpacity, View, type ViewInstance } from "react-native";
import Svg, { Circle, G, Path, Rect } from "react-native-svg";
import * as Audio from "../../../modules/riftview-audio";
import { useFontSize } from "../../hooks/font-size";
import { useColors } from "../../theme/colors";
import { NumberLineSlider } from "../numberLineSlider";
import { Slider } from "../slider";
import { Text } from "../themed";
import { type MenuAnchor, PlaybackSpeedMenu } from "./playbackSpeedMenu";
import { formatTime, withoutExtension } from "./time";

type AudioPlayerProps = {
    /** Local file:// URI of the downloaded audio file. */
    uri: string;
    /** Shown as the title when the file has no title tag. */
    fileName: string;
    /** Cover art from the host (its preview of the file), used if the file has none embedded. */
    fallbackArtworkUri?: string | null;
    /** Loaded and ready (filePrev.tsx keeps its loading screen up until then). */
    onReady?: () => void;
    /** The file can't be played on this phone. */
    onError: (message: string) => void;
};

export default function AudioPlayer({ uri, fileName, fallbackArtworkUri, onReady, onError }: AudioPlayerProps) {
    const c = useColors();
    // Settings → Text Size. Body text uses it directly; the bigger labels keep
    // their proportions (designed at the "regular" size, 16).
    const font_size = useFontSize();
    const scale = font_size / 16;

    // --- Playback state (from the native player) -----------------------------
    const [loaded, setLoaded] = useState(false);
    const [metadata, setMetadata] = useState<Audio.AudioMetadata>({});
    const [duration, setDuration] = useState(0);
    const [position, setPosition] = useState(0);
    const [audioPlaying, setAudioPlaying] = useState<boolean>(false);
    /** Where the user is dragging the progress slider (null when not dragging). */
    const [scrubbing, setScrubbing] = useState<number | null>(null);
    const [artworkFailed, setArtworkFailed] = useState(false);

    // Pitch in semitones (-24…24), shown on the note button and the number line.
    const [numberLine, setNumberLine] = useState<number>(0);
    const [pitchSelected, setPitchSelected] = useState<boolean>(false);

    const [playbackMenu, setPlaybackMenu] = useState<boolean>(false);
    // Note: playback speed can only be these numbers: 0.5, 1, 1.25, 1.5, 2, 4, 8, 10
    const [playbackSpeed, setPlaybackSpeed] = useState<number>(1);
    // Where the speed button is on screen, so the menu opens right above it.
    const speedButton = useRef<ViewInstance>(null);
    const [speedAnchor, setSpeedAnchor] = useState<MenuAnchor | null>(null);

    // Load the file and its tags, then start playing. Unload on close.
    useEffect(() => {
        let cancelled = false;
        const statusSub = Audio.onStatus((s) => {
            if (cancelled) return;
            setPosition(s.position);
            if (s.duration > 0) setDuration(s.duration);
            setAudioPlaying(s.playing);
        });
        Promise.all([Audio.getMetadata(uri).catch(() => ({})), Audio.load(uri)])
            .then(([tags, { duration: length }]) => {
                if (cancelled) return;
                setMetadata(tags);
                setDuration(length);
                setPosition(0);
                setLoaded(true);
                onReady?.();
            })
            .catch((e: { code?: string; message?: string }) => {
                if (cancelled) return;
                onError(
                    e?.code === Audio.AUDIO_UNSUPPORTED || !e?.message
                        ? "This audio format can't be played on this phone."
                        : e.message,
                );
            });
        return () => {
            cancelled = true;
            statusSub.remove();
            Audio.unload();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- reload only for a new file
    }, [uri]);

    // Speed and pitch: applied once loaded, and whenever they change.
    useEffect(() => {
        if (loaded) Audio.setRate(playbackSpeed);
    }, [loaded, playbackSpeed]);
    useEffect(() => {
        if (loaded) Audio.setPitch(numberLine);
    }, [loaded, numberLine]);
    // Keep the screen on while audio is playing; let it sleep again when paused,
    // finished or closed.
    useEffect(() => {
        if (!audioPlaying) return;
        activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => {});
        return () => {
            deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => {});
        };
    }, [audioPlaying]);
    // Opening a track plays it.
    useEffect(() => {
        if (loaded) Audio.play().catch(() => {});
    }, [loaded]);

    function togglePlay() {
        if (!loaded) return;
        setAudioPlaying(!audioPlaying); // the status event confirms it
        (audioPlaying ? Audio.pause() : Audio.play()).catch(() => {});
    }

    function openPlaybackMenu() {
        speedButton.current?.measureInWindow((x, y, width, height) => {
            setSpeedAnchor({ x, y, width, height });
            setPlaybackMenu(true);
        });
    }

    const shown = scrubbing ?? position;
    const title = metadata.title ?? withoutExtension(fileName);
    const artist = metadata.artist ?? metadata.album ?? "Unknown Artist";
    const artwork = artworkFailed ? null : (metadata.artworkUri ?? fallbackArtworkUri ?? null);

    return(
        <View style={styles.content}>
            {/* Cover art: embedded in the file, else the host's, else the placeholder */}
            {artwork ? (
                <Image source={{ uri: artwork }} style={styles.coverImg} contentFit="cover"
                    onError={() => setArtworkFailed(true)} />
            ) : (
                <View style={styles.coverImg}>
                    <Svg width="100%" height="100%" viewBox="0 0 100 100">
                        <Rect width="100" height="100" fill="#c2c2c2" />
                        <G stroke="#8c8c8c" strokeWidth={4} strokeLinecap="round" strokeLinejoin="round">
                            <Path d="M64.7,57.4v-24.1c0-1-.9-1.9-1.9-1.9-.2,0-.3,0-.5.1l-18.6,5.4c-.8.3-1.3,1-1.3,1.8v24.3" fill="none" />
                            <Circle cx="59.1" cy="57.4" r="5.6" fill="#8c8c8c" />
                            <Circle cx="36.8" cy="63" r="5.6" fill="#8c8c8c" />
                        </G>
                    </Svg>
                </View>
            )}

            <View style={styles.controlsContainer}>
                <View style={styles.textControls}>
                    <Text style={[styles.textHeader, { fontSize: font_size }]} numberOfLines={1}>{title}</Text>
                    <Text style={{ fontSize: font_size }} numberOfLines={1}>{artist}</Text>
                </View>

                <View style={styles.sliderContainer}>
                    {/* Drag to scrub; the player seeks when the finger lifts. */}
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
                            Audio.seekTo(v);
                        }}
                        colors={{ activeTrack: c.text, inactiveTrack: c.separator, thumb: c.text }}
                    />
                    <View style={styles.progressMarkers}>
                        <Text style={{ fontSize: font_size, fontVariant: ["tabular-nums"] }}>{formatTime(shown)}</Text>
                        <Text style={{ fontSize: font_size, fontVariant: ["tabular-nums"] }}>
                            -{formatTime(Math.max(duration - shown, 0))}
                        </Text>
                    </View>
                </View>

                <View style={styles.audioControls}>
                    {/* Pitch: shows / hides the pitch slider below */}
                    <TouchableOpacity style={styles.pitchButton} onPress={()=>setPitchSelected(!pitchSelected)}
                        accessibilityRole="button" accessibilityLabel={`Pitch ${numberLine} semitones`}>
                        <Svg width={25} height={25} viewBox="0 0 24 24" color={c.text} fill="none"
                            stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                            <Path d="M19,6l-5.2-3.9c-.2-.2-.5-.1-.7,0,0,.2-.1.3-.1.4v15.5" />
                            <Circle cx="9" cy="18" r="4" fill="currentColor" />
                        </Svg>

                        <Text style={[styles.pitchLabel, { fontSize: 18 * scale }]}>{numberLine}</Text>
                        <Text style={[styles.pitchHash, { fontSize: 18 * scale }]}>#</Text>
                    </TouchableOpacity>

                    {/* Play / pause */}
                    <TouchableOpacity style={styles.playButton} onPress={togglePlay}
                        accessibilityRole="button" accessibilityLabel={audioPlaying ? "Pause" : "Play"}>
                        {!audioPlaying ? (
                            <Svg width={PLAY_SIZE} height={PLAY_SIZE} viewBox="0 0 24 24" color={c.text} fill="currentColor"
                                stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                                <Path d="M5,5c0-1.1.9-2,2-2,.4,0,.7,0,1,.3l12,7c1,.5,1.3,1.7.7,2.7-.1.3-.4.6-.7.7l-12,7c-.9.6-2.2.3-2.7-.7-.2-.3-.3-.6-.3-1V5Z" />
                            </Svg>
                        ) : (
                            <Svg width={PLAY_SIZE} height={PLAY_SIZE} viewBox="0 0 24 24" color={c.text} fill="currentColor"
                                stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                                <Rect x="14" y="3" width="5" height="18" rx="1" ry="1" />
                                <Rect x="5" y="3" width="5" height="18" rx="1" ry="1" />
                            </Svg>
                        )}
                    </TouchableOpacity>
                    {/* Playback speed */}
                    <View ref={speedButton} collapsable={false}>
                        <TouchableOpacity onPress={openPlaybackMenu}
                            accessibilityRole="button" accessibilityLabel={`Playback speed ${playbackSpeed}x`}>
                            <Text style={[styles.playbackControl, { fontSize: 25 * scale }]}>{playbackSpeed}x</Text>
                        </TouchableOpacity>
                    </View>
                    
                </View>
            </View>
            {/* REPRESENTS PITCH, Value changes by half notes, Number line: -24…24 in steps of 1, starts at 0. */}
            {pitchSelected && (
                <NumberLineSlider
                    value={numberLine}
                    onValueChange={setNumberLine}
                    colors={{ tick: "#9e9e9e" }}
                    style={styles.numberLine}
                />
            )}

            {/* Playback Speed menu: opens above the speed button; picking a speed sets it and closes the menu. */}
            <PlaybackSpeedMenu
                visible={playbackMenu}
                anchor={speedAnchor}
                speed={playbackSpeed}
                onSelect={(speed) => {
                    setPlaybackSpeed(speed);
                    setPlaybackMenu(false);
                }}
                onClose={() => setPlaybackMenu(false)}
            />
        </View>
    );
}

/** Keep-awake tag, so this doesn't clash with other screens keeping the screen on. */
const KEEP_AWAKE_TAG = "riftview-audio-player";

/** Play / pause icon size. */
const PLAY_SIZE = 45;

const styles = StyleSheet.create({
    content: {
        padding: 20,
        flex: 1,
        flexDirection: "column",
        alignItems: "center",
        gap: 70,
    },
    coverImg: {
        borderRadius: 7,
        width: 300,
        height: 300,
        overflow: "hidden",
        boxShadow: '0px 4px 6px 0px rgba(0, 0, 0, 0.25)',
    },
    controlsContainer: {
        width: 300,
        gap: 20,
    },
    audioControls: {
        width: 300,
        minHeight: PLAY_SIZE, // the play button is out of the layout, so keep room for it
        flexDirection: "row",
        justifyContent: "space-between",
        alignItems: "center",
    },
    // Out of the layout so it stays dead centre whatever the side controls
    // measure (e.g. "1.25x" vs "1x").
    playButton: {
        position: "absolute",
        left: "50%",
        top: "50%",
        marginLeft: -PLAY_SIZE / 2,
        marginTop: -PLAY_SIZE / 2,
        width: PLAY_SIZE,
        height: PLAY_SIZE,
    },
    textHeader: {
        fontWeight: "bold",
    },
    textControls: {
        flexDirection: "column",
        gap: 5,
    },
    progressMarkers: {
        flexDirection: "row",
        justifyContent: "space-between"
    },
    sliderContainer: {
        flexDirection: "column"
    },
    playbackControl: {
        fontSize: 25
    },
    numberLine: {
        width: 300,
        marginTop: -15,
    },
    pitchButton: {
        flexDirection: "row",
    },
    pitchHash: {
        position: "absolute",
        left: 26,
        top: -7,
        fontSize: 18,
    },
    // Out of the layout so a wider number (e.g. -24) doesn't shift the other
    // controls. Same spot as before: right of the 25 pt icon, 15 pt down.
    pitchLabel: {
        position: "absolute",
        left: 25,
        top: 15,
        fontSize: 18,
    },
});