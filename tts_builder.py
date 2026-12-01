import asyncio
import json
import math
import os
import shutil
import struct
import subprocess
import wave
import edge_tts

SAMPLE_RATE = 24000


async def generate_clip(text, out_mp3, voice, rate, pitch):
    communicate = edge_tts.Communicate(text=text, voice=voice, rate=rate, pitch=pitch)
    await communicate.save(out_mp3)


def build_sfx(sfx_type, duration, out_wav):
    dur = max(0.35, min(duration, 4.0))
    if sfx_type == "ting":
        expr = (
            "0.35*sin(2*PI*1760*t)*exp(-7*t) + "
            "0.18*sin(2*PI*2637*t)*exp(-10*t)"
        )
        subprocess.run([
            "ffmpeg", "-y", "-f", "lavfi",
            "-i", f"aevalsrc='{expr}':s={SAMPLE_RATE}:d={dur}",
            "-ac", "1", out_wav
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    elif sfx_type == "pop":
        pad = max(0.05, dur - 0.18)
        expr = "0.42*sin(2*PI*(240+540*t)*t)*exp(-22*t)"
        subprocess.run([
            "ffmpeg", "-y", "-f", "lavfi",
            "-i", f"aevalsrc='{expr}':s={SAMPLE_RATE}:d=0.18",
            "-af", f"apad=pad_dur={pad}",
            "-ar", str(SAMPLE_RATE), "-ac", "1", out_wav
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    elif sfx_type == "water":
        fade_out_st = max(0.0, dur - 0.25)
        subprocess.run([
            "ffmpeg", "-y", "-f", "lavfi",
            "-i", f"anoisesrc=color=pink:amplitude=0.18:r={SAMPLE_RATE}:d={dur}",
            "-af", f"bandpass=f=1100:width_type=h:w=900,tremolo=f=6:d=0.45,afade=t=in:st=0:d=0.15,afade=t=out:st={fade_out_st}:d=0.25",
            "-ar", str(SAMPLE_RATE), "-ac", "1", out_wav
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    else:
        subprocess.run([
            "ffmpeg", "-y", "-f", "lavfi",
            "-i", f"anullsrc=r={SAMPLE_RATE}:cl=mono",
            "-t", str(dur), out_wav
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)


def build_bgm(total_duration, bgm_vol, out_wav):
    notes = [261.63, 196.00, 220.00, 174.61]
    note_len = 1.2
    loop_len = note_len * len(notes)
    loops = math.ceil(total_duration / loop_len) + 1

    terms = []
    for i in range(loops * len(notes)):
        freq = notes[i % len(notes)]
        start = i * note_len
        end = start + note_len
        env = f"between(t,{start},{end})*sin(PI*(t-{start})/{note_len})"
        terms.append(f"({env})*(0.14*sin(2*PI*{freq}*t) + 0.05*sin(2*PI*{freq*1.5}*t))")

    expr = "+".join(terms)
    subprocess.run([
        "ffmpeg", "-y", "-f", "lavfi",
        "-i", f"aevalsrc='{expr}':s={SAMPLE_RATE}:d={total_duration + 0.5}",
        "-af", f"lowpass=f=1400,volume={bgm_vol}",
        "-t", str(total_duration), "-ac", "1", out_wav
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)


def get_wav_duration_and_envelope(wav_path, fps):
    with wave.open(wav_path, "rb") as wf:
        rate = wf.getframerate()
        channels = wf.getnchannels()
        n_frames = wf.getnframes()
        raw = wf.readframes(n_frames)

    duration = n_frames / float(rate)
    total_video_frames = max(1, math.ceil(duration * fps))
    samples_per_video_frame = max(1, int(rate / fps))

    fmt = f"<{n_frames * channels}h"
    samples = struct.unpack(fmt, raw)
    if channels > 1:
        samples = samples[::channels]

    envelope = []
    for f in range(total_video_frames):
        start = f * samples_per_video_frame
        end = min(len(samples), start + samples_per_video_frame)
        if start >= end:
            envelope.append(0.0)
            continue
        chunk = samples[start:end]
        rms = math.sqrt(sum(s * s for s in chunk) / len(chunk)) / 32768.0
        mouth = min(1.0, max(0.0, (rms - 0.015) * 6.5))
        envelope.append(round(mouth, 3))

    return duration, envelope


async def main():
    with open("story.json", "r", encoding="utf-8") as f:
        story = json.load(f)

    fps = story.get("fps", 30)
    bgm_vol = float(story.get("bgmVolume", 0.16))
    v_cfg = story.get("voice", {})
    default_voice = v_cfg.get("defaultVoice", "id-ID-ArdiNeural")
    default_rate = v_cfg.get("rate", "+8%")
    default_pitch = v_cfg.get("pitch", "+0Hz")

    os.makedirs("temp_audio", exist_ok=True)
    os.makedirs("public", exist_ok=True)

    voice_only_list = []
    mixed_scene_list = []
    full_envelope = []
    scene_timings = []

    for idx, sc in enumerate(story["scenes"]):
        text = sc.get("narration", "").strip()
        voice = sc.get("voice", default_voice)
        rate = sc.get("rate", default_rate)
        pitch = sc.get("pitch", default_pitch)
        sfx_type = sc.get("sfx", "")

        mp3_path = f"temp_audio/sc_{idx}.mp3"
        voice_wav = f"temp_audio/voice_{idx}.wav"
        sfx_wav = f"temp_audio/sfx_{idx}.wav"
        scene_mix_wav = f"temp_audio/mix_{idx}.wav"

        if text:
            await generate_clip(text, mp3_path, voice, rate, pitch)
            subprocess.run([
                "ffmpeg", "-y", "-i", mp3_path,
                "-af", "apad=pad_dur=0.28",
                "-ar", str(SAMPLE_RATE), "-ac", "1", voice_wav
            ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        else:
            dur_fallback = sc.get("duration", 2.5)
            subprocess.run([
                "ffmpeg", "-y", "-f", "lavfi",
                "-i", f"anullsrc=r={SAMPLE_RATE}:cl=mono",
                "-t", str(dur_fallback), voice_wav
            ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)

        dur, env = get_wav_duration_and_envelope(voice_wav, fps)
        scene_timings.append({
            "duration": round(dur, 4),
            "speaker": sc.get("speaker", "narator")
        })
        full_envelope.extend(env)
        voice_only_list.append(f"file '{os.path.abspath(voice_wav)}'")

        if sfx_type:
            build_sfx(sfx_type, dur, sfx_wav)
            subprocess.run([
                "ffmpeg", "-y",
                "-i", voice_wav, "-i", sfx_wav,
                "-filter_complex", "[0:a][1:a]amix=inputs=2:duration=first:dropout_transition=1",
                "-ar", str(SAMPLE_RATE), "-ac", "1", scene_mix_wav
            ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
            mixed_scene_list.append(f"file '{os.path.abspath(scene_mix_wav)}'")
        else:
            mixed_scene_list.append(f"file '{os.path.abspath(voice_wav)}'")

    voice_list_path = "temp_audio/voice_list.txt"
    with open(voice_list_path, "w", encoding="utf-8") as f:
        f.write("\n".join(voice_only_list))

    all_voice_wav = "temp_audio/all_voice.wav"
    subprocess.run([
        "ffmpeg", "-y", "-f", "concat", "-safe", "0",
        "-i", voice_list_path, "-c", "copy", all_voice_wav
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)

    mix_list_path = "temp_audio/mix_list.txt"
    with open(mix_list_path, "w", encoding="utf-8") as f:
        f.write("\n".join(mixed_scene_list))

    all_dialog_sfx_wav = "temp_audio/all_dialog_sfx.wav"
    subprocess.run([
        "ffmpeg", "-y", "-f", "concat", "-safe", "0",
        "-i", mix_list_path, "-c", "copy", all_dialog_sfx_wav
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)

    total_dur = sum(s["duration"] for s in scene_timings)
    bgm_wav = "temp_audio/bgm.wav"
    build_bgm(total_dur, bgm_vol, bgm_wav)

    # Auto-ducking BGM saat suara narator muncul, lalu gabung dengan SFX
    ducked_bgm_wav = "temp_audio/ducked_bgm.wav"
    duck_res = subprocess.run([
        "ffmpeg", "-y",
        "-i", bgm_wav, "-i", all_voice_wav,
        "-filter_complex", "[0:a][1:a]sidechaincompress=threshold=0.02:ratio=6:attack=20:release=250:level_sc=1[out]",
        "-map", "[out]", "-ar", str(SAMPLE_RATE), "-ac", "1", ducked_bgm_wav
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    bgm_source = ducked_bgm_wav if duck_res.returncode == 0 and os.path.exists(ducked_bgm_wav) else bgm_wav

    subprocess.run([
        "ffmpeg", "-y",
        "-i", all_dialog_sfx_wav, "-i", bgm_source,
        "-filter_complex", "[0:a][1:a]amix=inputs=2:duration=first:weights=1.0 1.0",
        "-c:a", "aac", "-b:a", "192k", "narration.m4a"
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)

    with open("public/voice_timeline.json", "w", encoding="utf-8") as f:
        json.dump({
            "fps": fps,
            "scenes": scene_timings,
            "mouthEnvelope": full_envelope
        }, f)

    shutil.rmtree("temp_audio", ignore_errors=True)
    print(f"Selesai! Total durasi {total_dur:.2f}s dengan Voice + SFX + Auto-Ducking BGM.")


if __name__ == "__main__":
    asyncio.run(main())