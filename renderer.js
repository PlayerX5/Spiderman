const { ipcRenderer } = require('electron');
const fs = require('fs');
const path = require('path');

const canvas = document.getElementById('sprite-canvas');
const ctx = canvas.getContext('2d');
ctx.imageSmoothingEnabled = false;

// Screen bounds state
let screenBounds = {
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  bounds: { x: 0, y: 0, width: 1920, height: 1080 }
};

// Character position on screen (desktop pixel coordinates)
let desktopX = 0;
let desktopY = 0;

// Render scale configuration
const TARGET_RENDER_HEIGHT = 128; // On-screen character height in desktop pixels (100-150px range)
const DISP_SIZE = 128; // Container canvas width & height (128x128)

// Frame Cache storing sliced frame info for all states (e.g. idle_0 .. sit_taskbar_right_1)
const frameCache = {};
const stateFrameCounts = {}; // Stores total frame count per state (e.g. 2 for sit_taskbar_left, 4 for idle)

// Behavior States
const STATES = {
  IDLE: 'IDLE',
  WALK_LEFT: 'WALK_LEFT',
  WALK_RIGHT: 'WALK_RIGHT',
  CLIMB_UP: 'CLIMB_UP',
  CLIMB_DOWN: 'CLIMB_DOWN',
  WAVE: 'WAVE',
  SIT: 'SIT',
  SLEEP: 'SLEEP',
  STRETCH: 'STRETCH',
  LOOK_AROUND: 'LOOK_AROUND',
  SIT_TASKBAR_LEFT: 'SIT_TASKBAR_LEFT',
  SIT_TASKBAR_RIGHT: 'SIT_TASKBAR_RIGHT'
};

let currentState = STATES.IDLE;
let lastState = null;
let stateTimer = 0; // ms remaining in current state
let currentAnim = 'idle';
let currentFrame = 0;
let animTimer = 0;
let lastWalkDir = 'right'; // Tracks last horizontal movement direction ('left' or 'right')

// Movement speeds (pixels per second)
const WALK_SPEED = 90;
const CLIMB_SPEED = 70;

// Animation durations (ms per frame)
const ANIM_SPEEDS = {
  idle: 250,
  walk_left: 140,
  walk_right: 140,
  climb_left: 160,
  climb_right: 160,
  wave_left: 180,
  wave_right: 180,
  sit: 260,
  sleep: 350,
  stretch: 220,
  look_around: 220,
  sit_taskbar_left: 260,
  sit_taskbar_right: 260
};

// Load sprite-config.json and slice raw PNGs respecting layout and optional frameIndices
function loadAndSliceSprites() {
  return new Promise((resolve, reject) => {
    const configPath = path.join(__dirname, 'sprite-config.json');
    if (!fs.existsSync(configPath)) {
      console.error('[Sprite Load Error] sprite-config.json not found!');
      return reject(new Error('sprite-config.json missing'));
    }

    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const spriteEntries = config.sprites || [];

    let loadedCount = 0;
    let totalFramesCreated = 0;

    const totalFiles = spriteEntries.length;

    spriteEntries.forEach(entry => {
      let imgPath = path.join(__dirname, entry.file);
      if (!fs.existsSync(imgPath)) {
        const altPath = path.join(__dirname, entry.file.replace(/_/g, ' '));
        if (fs.existsSync(altPath)) {
          imgPath = altPath;
        } else {
          console.error(`[Sprite Error] File '${entry.file}' for state '${entry.state}' does not exist at ${imgPath}`);
          return;
        }
      }

      const img = new Image();
      img.onload = () => {
        const layout = entry.layout || '2x2';
        let cols = 2, rows = 2;
        if (layout === 'vstack4') { cols = 1; rows = 4; }
        else if (layout === 'hstack4') { cols = 4; rows = 1; }

        const frameW = Math.floor(img.width / cols);
        const frameH = Math.floor(img.height / rows);

        // Precompute natural 4 frame rects
        const naturalRects = [];
        for (let f = 0; f < 4; f++) {
          let col = 0, row = 0;
          if (layout === '2x2') {
            col = f % 2;
            row = Math.floor(f / 2);
          } else if (layout === 'vstack4') {
            col = 0;
            row = f;
          } else if (layout === 'hstack4') {
            col = f;
            row = 0;
          }
          naturalRects.push({
            x: col * frameW,
            y: row * frameH,
            width: frameW,
            height: frameH
          });
        }

        const indices = entry.frameIndices || [0, 1, 2, 3];
        stateFrameCounts[entry.state] = indices.length;

        indices.forEach((sourceIdx, frameIdx) => {
          const rect = naturalRects[sourceIdx];
          const key = `${entry.state}_${frameIdx}`;
          frameCache[key] = {
            img: img,
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height
          };
          totalFramesCreated++;
        });

        loadedCount++;
        console.log(`[Loaded Raw Sprite] '${entry.file}' -> State: '${entry.state}' (${entry.layout}, frameIndices:[${indices.join(',')}]) | Frames Cached: ${indices.length} (${frameW}x${frameH}px)`);

        if (entry.state === 'sleep') {
          console.log(`[Sleep Frame Slices] File: '${entry.file}' (${entry.layout}, ${img.width}x${img.height}px):`);
          indices.forEach((_, f) => {
            const fc = frameCache[`sleep_${f}`];
            console.log(`  sleep_${f}: x=${fc.x}, y=${fc.y}, width=${fc.width}, height=${fc.height}`);
          });
        }

        if (loadedCount === totalFiles) {
          console.log(`[Sprite Validation SUCCESS] Successfully loaded ${loadedCount}/${totalFiles} raw sprite entries resulting in ${totalFramesCreated} sliced frames!`);
          resolve();
        }
      };

      img.onerror = (err) => {
        console.error(`[Sprite Load Error] Failed to load image '${entry.file}' for state '${entry.state}':`, err);
      };

      img.src = path.basename(imgPath);
    });
  });
}

// Initialize screen dimensions & position after loading sprites
async function init() {
  try {
    await loadAndSliceSprites();
  } catch (err) {
    console.error('Fatal: Failed to load and slice sprites:', err);
    return;
  }

  try {
    const bounds = await ipcRenderer.invoke('get-screen-bounds');
    if (bounds) {
      screenBounds = bounds;
    }
  } catch (err) {
    console.error('Failed to get screen bounds:', err);
  }

  const { workArea } = screenBounds;
  // Position along bottom taskbar line
  desktopX = workArea.x + workArea.width - DISP_SIZE - 100;
  desktopY = workArea.y + workArea.height - DISP_SIZE;

  ipcRenderer.send('move-window', { x: desktopX, y: desktopY });

  // On launch, immediately pick an active behavior
  pickNextBehavior(true);

  let lastTime = performance.now();
  function gameLoop(now) {
    const delta = Math.min(now - lastTime, 100); // cap delta at 100ms
    lastTime = now;

    update(delta);
    render();

    requestAnimationFrame(gameLoop);
  }

  requestAnimationFrame(gameLoop);
}

// Select a new behavior
function pickNextBehavior(isLaunch = false) {
  const { workArea } = screenBounds;
  const minX = workArea.x;
  const maxX = workArea.x + workArea.width - DISP_SIZE;
  const minY = workArea.y;
  const maxY = workArea.y + workArea.height - DISP_SIZE;

  const isAtBottom = Math.abs(desktopY - maxY) < 25;
  const isAtLeftEdge = Math.abs(desktopX - minX) < 25;
  const isAtRightEdge = Math.abs(desktopX - maxX) < 25;
  const isAtTopEdge = Math.abs(desktopY - minY) < 25;

  const sitTaskbarChoice = (lastWalkDir === 'left') ? STATES.SIT_TASKBAR_LEFT : STATES.SIT_TASKBAR_RIGHT;

  if (isLaunch) {
    const launchChoices = [sitTaskbarChoice, STATES.STRETCH, STATES.LOOK_AROUND, STATES.WAVE, STATES.SLEEP];
    const choice = launchChoices[Math.floor(Math.random() * launchChoices.length)];
    setBehavior(choice, 6000);
    return;
  }

  // Construct unified weighted state pool based on location
  const pool = [];

  if (isAtTopEdge) {
    pool.push(
      { state: STATES.CLIMB_DOWN, weight: 6 },
      { state: STATES.LOOK_AROUND, weight: 3 },
      { state: STATES.STRETCH, weight: 2 },
      { state: STATES.WAVE, weight: 2 },
      { state: STATES.IDLE, weight: 2 },
      { state: STATES.SIT, weight: 2 }
    );
  } else if ((isAtLeftEdge || isAtRightEdge) && !isAtBottom) {
    // Vertical wall mid-climb: strongly prefer climbing down to return to ground
    pool.push(
      { state: STATES.CLIMB_DOWN, weight: 8 },
      { state: STATES.CLIMB_UP, weight: 3 },
      { state: STATES.LOOK_AROUND, weight: 2 }
    );
  } else {
    // Taskbar / Ground level (including bottom corners)
    // If just finished climbing down, force moving away from edge
    if (lastState === STATES.CLIMB_DOWN) {
      const walkAway = isAtLeftEdge ? STATES.WALK_RIGHT : STATES.WALK_LEFT;
      pool.push(
        { state: walkAway, weight: 6 },
        { state: sitTaskbarChoice, weight: 4 },
        { state: STATES.WAVE, weight: 4 },
        { state: STATES.STRETCH, weight: 4 },
        { state: STATES.SLEEP, weight: 3 },
        { state: STATES.SIT, weight: 3 }
      );
    } else {
      pool.push(
        { state: sitTaskbarChoice, weight: 5 },
        { state: STATES.WAVE, weight: 5 },
        { state: STATES.STRETCH, weight: 5 },
        { state: STATES.SLEEP, weight: 4 },
        { state: STATES.SIT, weight: 4 },
        { state: STATES.LOOK_AROUND, weight: 4 },
        { state: STATES.IDLE, weight: 3 },
        { state: STATES.WALK_LEFT, weight: 4 },
        { state: STATES.WALK_RIGHT, weight: 4 },
        { state: STATES.CLIMB_UP, weight: 3 } // Healthy climb weight so wall crawling triggers regularly
      );
    }
  }

  // Prevent immediate back-to-back repetition of the exact same state
  const validPool = pool.filter(item => item.state !== lastState);
  const activePool = validPool.length > 0 ? validPool : pool;

  // Calculate total weight and raw probability values for logging
  const totalWeight = activePool.reduce((sum, item) => sum + item.weight, 0);

  const rawWeights = {};
  activePool.forEach(item => {
    rawWeights[item.state] = {
      weight: item.weight,
      probabilityPct: parseFloat(((item.weight / totalWeight) * 100).toFixed(1))
    };
  });

  console.log(`[Weight Log Raw] TotalWeight: ${totalWeight} | RawWeights:`, JSON.stringify(rawWeights));

  // Weighted random pick
  let roll = Math.random() * totalWeight;
  let selectedState = activePool[0].state;
  for (const item of activePool) {
    if (roll < item.weight) {
      selectedState = item.state;
      break;
    }
    roll -= item.weight;
  }

  // Duration for state (between 4 and 10 seconds for natural idle pacing)
  let duration = Math.floor(Math.random() * 6000) + 4000;
  if (selectedState === STATES.SLEEP || selectedState === STATES.SIT_TASKBAR_LEFT || selectedState === STATES.SIT_TASKBAR_RIGHT) {
    duration = Math.floor(Math.random() * 5000) + 6000; // 6 to 11 seconds for relaxed states
  } else if (selectedState === STATES.WALK_LEFT) {
    const distToLeft = desktopX - minX;
    duration = Math.min(duration, Math.ceil((distToLeft / WALK_SPEED) * 1000) + 1000);
    if (duration < 4000) duration = 4000;
  } else if (selectedState === STATES.WALK_RIGHT) {
    const distToRight = maxX - desktopX;
    duration = Math.min(duration, Math.ceil((distToRight / WALK_SPEED) * 1000) + 1000);
    if (duration < 4000) duration = 4000;
  }

  setBehavior(selectedState, duration);
}

function setBehavior(state, duration) {
  lastState = currentState;
  currentState = state;
  stateTimer = duration;
  currentFrame = 0;
  animTimer = 0;

  const { workArea } = screenBounds;
  const minY = workArea.y;
  const maxY = workArea.y + workArea.height - DISP_SIZE;
  const minX = workArea.x;
  const maxX = workArea.x + workArea.width - DISP_SIZE;

  switch (state) {
    case STATES.IDLE:
      currentAnim = 'idle';
      break;

    case STATES.WAVE:
      currentAnim = (lastWalkDir === 'left') ? 'wave_left' : 'wave_right';
      desktopY = maxY; // Snap to taskbar ground
      ipcRenderer.send('move-window', { x: desktopX, y: desktopY });
      break;

    case STATES.WALK_LEFT:
      currentAnim = 'walk_left';
      lastWalkDir = 'left';
      break;

    case STATES.WALK_RIGHT:
      currentAnim = 'walk_right';
      lastWalkDir = 'right';
      break;

    case STATES.SIT:
      currentAnim = 'sit';
      desktopY = maxY; // Snap to taskbar ground
      ipcRenderer.send('move-window', { x: desktopX, y: desktopY });
      break;

    case STATES.SLEEP:
      currentAnim = 'sleep';
      desktopY = maxY; // Snap to taskbar ground
      ipcRenderer.send('move-window', { x: desktopX, y: desktopY });
      break;

    case STATES.STRETCH:
      currentAnim = 'stretch';
      desktopY = maxY; // Snap to taskbar ground
      ipcRenderer.send('move-window', { x: desktopX, y: desktopY });
      break;

    case STATES.LOOK_AROUND:
      currentAnim = 'look_around';
      break;

    case STATES.SIT_TASKBAR_LEFT:
      currentAnim = 'sit_taskbar_left';
      desktopY = maxY; // Snap directly onto taskbar line
      ipcRenderer.send('move-window', { x: desktopX, y: desktopY });
      break;

    case STATES.SIT_TASKBAR_RIGHT:
      currentAnim = 'sit_taskbar_right';
      desktopY = maxY; // Snap directly onto taskbar line
      ipcRenderer.send('move-window', { x: desktopX, y: desktopY });
      break;

    case STATES.CLIMB_UP:
    case STATES.CLIMB_DOWN:
      // Determine wall side cleanly without mirroring
      if (Math.abs(desktopX - minX) <= Math.abs(desktopX - maxX)) {
        desktopX = minX;
        currentAnim = 'climb_left';
      } else {
        desktopX = maxX;
        currentAnim = 'climb_right';
      }
      ipcRenderer.send('move-window', { x: desktopX, y: desktopY });
      break;
  }

  console.log(`[State Transition] currentState: ${currentState} | currentFrameSet: ${currentAnim} | duration: ${duration}ms | x: ${Math.round(desktopX)}, y: ${Math.round(desktopY)}`);
}

// Update character movement & animation state
function update(delta) {
  const { workArea } = screenBounds;
  const minX = workArea.x;
  const maxX = workArea.x + workArea.width - DISP_SIZE;
  const minY = workArea.y;
  const maxY = workArea.y + workArea.height - DISP_SIZE;

  stateTimer -= delta;

  // Perform movement based on current state
  let moved = false;

  if (currentState === STATES.WALK_LEFT) {
    desktopX -= (WALK_SPEED * delta) / 1000;
    if (desktopX <= minX) {
      desktopX = minX;
      // Hit left wall: start climbing up on left wall
      setBehavior(STATES.CLIMB_UP, Math.floor(Math.random() * 5000) + 5000);
    } else {
      moved = true;
    }
  } else if (currentState === STATES.WALK_RIGHT) {
    desktopX += (WALK_SPEED * delta) / 1000;
    if (desktopX >= maxX) {
      desktopX = maxX;
      // Hit right wall: start climbing up on right wall
      setBehavior(STATES.CLIMB_UP, Math.floor(Math.random() * 5000) + 5000);
    } else {
      moved = true;
    }
  } else if (currentState === STATES.CLIMB_UP) {
    desktopY -= (CLIMB_SPEED * delta) / 1000;
    if (desktopY <= minY) {
      desktopY = minY;
      pickNextBehavior();
    } else {
      moved = true;
    }
  } else if (currentState === STATES.CLIMB_DOWN) {
    desktopY += (CLIMB_SPEED * delta) / 1000;
    if (desktopY >= maxY) {
      desktopY = maxY;
      pickNextBehavior();
    } else {
      moved = true;
    }
  }

  if (moved) {
    ipcRenderer.send('move-window', { x: desktopX, y: desktopY });
  }

  // Timer check for non-climbing state completion (climb completes full descent/ascent)
  if (stateTimer <= 0 && currentState !== STATES.CLIMB_DOWN && currentState !== STATES.CLIMB_UP) {
    pickNextBehavior();
  }

  // Advance animation frame
  animTimer += delta;
  const speed = ANIM_SPEEDS[currentAnim] || 200;
  if (animTimer >= speed) {
    animTimer %= speed;
    const totalFrames = stateFrameCounts[currentAnim] || 4;
    currentFrame = (currentFrame + 1) % totalFrames;
    console.log(`[Anim Frame Step] currentState: ${currentState} | currentFrameSet: ${currentAnim} | activeFrame: ${currentAnim}_${currentFrame} (frame ${currentFrame + 1} of ${totalFrames})`);
  }
}

// Draw frame to canvas using dynamic frame dimensions from frameCache
function render() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const frameKey = `${currentAnim}_${currentFrame}`;
  const frameInfo = frameCache[frameKey];

  if (!frameInfo) {
    console.error(`[Render Error] Missing frame key '${frameKey}' in sliced frameCache.`);
    return;
  }

  // Calculate scaled render size based on TARGET_RENDER_HEIGHT
  const scale = TARGET_RENDER_HEIGHT / frameInfo.height;
  const drawWidth = Math.round(frameInfo.width * scale);
  const drawHeight = Math.round(frameInfo.height * scale);

  const destX = Math.round((canvas.width - drawWidth) / 2);
  const destY = canvas.height - drawHeight; // Align feet to taskbar floor

  ctx.drawImage(
    frameInfo.img,
    frameInfo.x,
    frameInfo.y,
    frameInfo.width,
    frameInfo.height,
    destX,
    destY,
    drawWidth,
    drawHeight
  );
}

// Start app initialization
init();
