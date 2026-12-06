// Check if the URL contains the debug parameter
const urlParams = new URLSearchParams(window.location.search);
const debugParam = urlParams.get("debug") === "true";
const isFileProtocol = window.location.protocol === "file:";
const debug = debugParam || isFileProtocol;

const DB_COLLECTION = debug ? "roast_logs_test" : "roast_logs";
const ROAST_LOAD_ATTEMPTS = 3;
const ROAST_LOAD_TIMEOUT_MS = 15000;
const SAVE_ATTEMPTS = 3;
const SAVE_TIMEOUT_MS = 15000;
let roastDocuments = [];

function withTimeout(promise, timeoutMs, operationName) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`${operationName} timed out after ${timeoutMs / 1000} seconds`)), timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

function describeError(error) {
  if (error && typeof error === 'object') {
    const details = [error.code, error.message].filter(Boolean).join(': ');
    if (details) return details;
  }
  return String(error);
}

async function retryFirestoreOperation(operation, attempts, timeoutMs, operationName) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await withTimeout(Promise.resolve().then(operation), timeoutMs, operationName);
    } catch (error) {
      lastError = error;
      console.error(`${operationName} failed (attempt ${attempt}/${attempts}):`, error);
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }
  }

  throw new Error(`${operationName} failed after ${attempts} attempts: ${describeError(lastError)}`);
}

class BluetoothRoastLogger {
  constructor(debug = false) {
    this.debug = debug; // Enable debug mode if true
    this.device = null;
    this.server = null;
    this.targetService = null;
    this.writableCharacteristic = null;
    this.enableLogging = false;
    this.logData = [];
    this.loggingInterval = null;
    this.peripheralName = "DSD TECH"; // Target device name
    this.roastStartTime = null;
    this.noSleep = new NoSleep(); // Initialize NoSleep.js
    this.logStartTime = null; // Tracks when logging starts
    this.savePromise = null;
    this.savePending = false;

    this.initChart();
  }

  initChart() {
    // Chart setup
    const ctx = document.getElementById('chart').getContext('2d');
    this.chart = new Chart(ctx, {
      type: 'line',
      data: {
        datasets: [
          {
            label: 'BT',
            data: [],
            borderColor: 'rgba(57, 120, 168, 1)',
            backgroundColor: 'rgba(57, 120, 168, 0.12)',
            fill: false,
            tension: 0.1,
            borderWidth: 2.5,
            pointRadius: 0,
          },
          {
            label: 'ET',
            data: [],
            borderColor: 'rgba(184, 92, 92, 1)',
            backgroundColor: 'rgba(184, 92, 92, 0.10)',
            fill: false,
            tension: 0.1,
            borderWidth: 2.5,
            pointRadius: 0,
          },
          {
            label: 'RoR',
            data: [],
            borderColor: 'rgba(79, 138, 114, 1)',
            backgroundColor: 'rgba(79, 138, 114, 0.10)',
            fill: false,
            tension: 0.1,
            borderWidth: 2.5,
            pointRadius: 0,
            yAxisID: 'y1'
          }
        ]
      },
      options: {
        animation: false,
        responsive: true,
        maintainAspectRatio: false,
        layout: {
          padding: 8
        },
        plugins: {
          legend: {
            position: 'top',
            align: 'end',
            labels: {
              usePointStyle: true,
              pointStyle: 'circle',
              boxWidth: 7,
              boxHeight: 7,
              padding: 14,
              color: '#687684',
              font: {
                family: 'DM Sans',
                size: 16,
                weight: 600
              }
            }
          },
          tooltip: {
            titleFont: {
              family: 'DM Sans',
              size: 15,
              weight: 600
            },
            bodyFont: {
              family: 'DM Sans',
              size: 14,
              weight: 500
            },
            padding: 12
          }
        },
        scales: {
          x: {
            type: 'time', // Use the time scale
            time: {
              unit: 'second', // Display in seconds
              tooltipFormat: 'mm:ss', // Format for tooltips  
              displayFormats: {
                second: 'mm:ss'
              }
            },
            ticks: {
              display: false,
              autoSkip: true,
              maxTicksLimit: 10, // Adjust this value to control the number of ticks shown
              color: '#73808b',
              font: {
                family: 'DM Sans',
                  size: 15,
                weight: 500
              }
            },
          },
          y: {
            type: 'linear',
            position: 'left',
            title: {
              display: true,
              text: 'Temperature (°F)',
              color: '#687684',
              font: {
                family: 'DM Sans',
                  size: 16,
                weight: 600
              }
            },
            ticks: {
              beginAtZero: false,
              color: '#73808b',
              font: {
                family: 'DM Sans',
                  size: 15,
                weight: 500
              }
            }
          },
          y1: {
            type: 'linear',
            position: 'right',
            title: {
              display: true,
              text: 'Rate of Rise (°F/min)',
              color: '#687684',
              font: {
                family: 'DM Sans',
                  size: 16,
                weight: 600
              }
            },
            ticks: {
              beginAtZero: false,
              color: '#73808b',
              font: {
                family: 'DM Sans',
                  size: 15,
                weight: 500
              }
            },
            min: -50,
            max: 50,
            grid: {
              drawOnChartArea: false // Prevent gridlines from overlapping
            }
          }
        }
      }
    });

  }

  isRoasting() {
    return this.isLogging() && this.roastStartTime;
  }

  updateUIState() {
    document.getElementById("connectButton").disabled = this.connected;
    document.getElementById("startButton").disabled = !this.connected || this.isLogging();
    document.getElementById("stopButton").disabled = !this.connected || !this.isLogging() || this.roastStartTime;
    document.getElementById("chargeButton").disabled = !this.connected || !this.isLogging() || this.roastStartTime || !this.getCoffeeName();
    document.getElementById("dropButton").disabled = !this.connected || !this.isLogging() || !this.roastStartTime || this.roastEndTime;
    document.getElementById('coffeeName').disabled = this.isRoasting();
    document.getElementById('coffeeAmount').disabled = this.isRoasting();
    document.getElementById('saveButton').disabled = !this.isRoasting();
    document.getElementById('loadButton').disabled = this.isLogging() || this.isRoasting();
    document.getElementById('pinButton').style.display = (this.isLogging() || this.isRoasting() || !this.loadedRoastData || !this.loadedRoastData.roastEndTime || this.roastDataToMatch) ? 'none' : 'inline-block';
    document.getElementById('unpinButton').style.display = (this.isLogging() || !this.roastDataToMatch) ? 'none' : 'inline-block';
    document.getElementById("roastStartTime").textContent = this.roastStartTime ?
      this.roastStartTime.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true })
      : "-";
  }

  getCoffeeName() {
    return document.getElementById("coffeeName").value;
  }

  setCoffeeName(name) {
    document.getElementById("coffeeName").value = name;
  }

  getCoffeeBatchNum() {
    return document.getElementById("coffeeBatchNum").value;
  }

  setCoffeeBatchNum(batchNum) {
    document.getElementById("coffeeBatchNum").value = batchNum;
  }

  getCoffeeAmount() {
    return document.getElementById("coffeeAmount").value;
  }

  getCoffeePostAmount() {
    return document.getElementById("coffeePostAmount").value;
  }

  setCoffeeAmount(amount, postAmount) {
    document.getElementById("coffeeAmount").value = amount;
    document.getElementById("coffeePostAmount").value = postAmount;
    document.getElementById("coffeeWeightLoss").value = postAmount ? (((amount - postAmount) / amount) * 100).toFixed(2) : '-';
  }

  onConnected() {
    if (this.roastStartTime && !this.roastEndTime) {
      // Resume active roast logging
      this.startLogging(true);
    }
  }

  async connect() {
    if (this.debug) {
      console.log("Debug mode enabled: Skipping Bluetooth connection");
      this.connected = true;
      this.updateUIState();
      this.onConnected();
      return true;
    }

    try {
      console.log("Attempting to connect...");

      // Automatically connect to the device with the specified UUID
      this.device = await navigator.bluetooth.requestDevice({
        filters: [{ services: [0xFFE0] }] // Filter by service UUID
      });

      this.device.addEventListener('gattserverdisconnected', this.onDisconnected.bind(this));

      this.server = await this.device.gatt.connect();
      console.log(`Connected to ${this.device.name}`);
      this.connectServiceNotifications();


      this.connected = true;
      this.updateUIState(); // Enable buttons after successful connection
      this.onConnected();
      return true;
    } catch (error) {
      console.error("Connection failed:", error);
      this.connected = false;
      this.updateUIState(); // Keep buttons disabled on failure
      return false;
    }
  }

  async connectServiceNotifications() {
    const services = await this.server.getPrimaryServices();
    this.targetService = services[0]; // Assume first service is relevant
    const characteristics = await this.targetService.getCharacteristics();

    for (let characteristic of characteristics) {
      if (characteristic.properties.write || characteristic.properties.writeWithoutResponse) {
        this.writableCharacteristic = characteristic;
        // Set up to receive notifications from this characteristic
        await this.writableCharacteristic.startNotifications();
        this.writableCharacteristic.addEventListener('characteristicvaluechanged', this.handleData.bind(this));
        break;
      }
    }

    if (!this.writableCharacteristic) {
      throw new Error("Writable characteristic not found.");
    }

    console.log(`Writable characteristic found: ${this.writableCharacteristic.uuid}`);
  }

  // Handle disconnection and attempt reconnection
  onDisconnected(event) {
    console.warn("Device disconnected:", event.target.name);
    this.connected = false;
    this.updateUIState();

    // Optional: Automatically try to reconnect after a delay
    setTimeout(async () => {
      console.log("Attempting to reconnect...");
      try {
        if (this.device.gatt.connected) {
          console.log("Already connected");
          return;
        }
        this.server = await this.device.gatt.connect();
        this.connectServiceNotifications();
        console.log(`Reconnected to ${this.device.name}`);
        this.connected = true;
        this.updateUIState();
      } catch (reconnectError) {
        console.error("Reconnection failed:", reconnectError);
      }
    }, 2000); // Retry after 2 seconds
  }

  enableDurationCounter() {
    if (!this.durationInterval) {
      this.durationInterval = setInterval(() => {
        this.updateRoastDuration(); // Update duration every second
      }, 1000);
    }
  }

  resetParams() {
    this.roastStartTime = null;
    this.roastEndTime = null;
    document.getElementById("coffeePostAmount").value = "-";
    document.getElementById("coffeeWeightLoss").value = "-";
    this.logData = [];
  }

  startLogging(resume) {
    if (!resume) {
      if (this.roastStartTime && !confirm("You sure you want to clear collected data?"))
        return;

      this.resetParams();
      getNextBatchNum((nextBatchNum) => {
        this.setCoffeeBatchNum(nextBatchNum);
      });
    }

    if (this.debug) {
      console.log("Debug mode: Generating fake data...");
      this.enableLogging = true;
      this.logStartTime = new Date(); // Set log start time
      this.noSleep.enable();

      this.updateRoastDuration(); // Update duration immediately
      this.enableDurationCounter();

      this.loggingInterval = setInterval(() => {
        if (this.enableLogging) {
          this.generateFakeData();
        }
      }, 1000); // Generate fake data every 2 seconds
    } else {
      if (!this.writableCharacteristic) {
        console.error("Writable characteristic not available");
        return;
      }
      console.log("Starting logging...");
      this.enableLogging = true;
      this.logStartTime = new Date(); // Set log start time
      this.noSleep.enable();

      this.updateRoastDuration(); // Update duration immediately
      this.enableDurationCounter();

      const readCommand = "#001Nrn";
      const data = new TextEncoder().encode(readCommand);

      this.loggingInterval = setInterval(() => {
        if (this.enableLogging) {
          this.writableCharacteristic.writeValueWithoutResponse(data)
            .then(() => console.log("Command sent successfully"))
            .catch(err => console.error("Error writing value:", err));
        }
      }, 1000); // Send the command every second
    }

    this.updateUIState();
  }



  stopLogging() {
    clearInterval(this.loggingInterval);
    this.enableLogging = false;
    this.stopDurationCounter();
    this.updateUIState();
    this.noSleep.disable();
    console.log("Logging stopped");
  }

  isLogging() {
    return this.enableLogging;
  }

  /**
   * Generates and logs fake data for testing.
   */
  generateFakeData() {
    const bt = Math.random() * 300 + 150; // Random BT temperature between 150-450
    const met = Math.random() * 300 + 150; // Random MET temperature between 150-450

    this.processData(bt, met);
  }

  // Handle data received from the device (this is the 'characteristicvaluechanged' event handler)
  handleData(event) {
    const characteristic = event.target;
    const data = characteristic.value;
    this.parseIncomingSensorData(data);
  }

  parseIncomingSensorData(data) {
    const lastResponse = new TextDecoder().decode(data);
    console.log(`Received data: ${lastResponse}`);

    if (lastResponse.length >= 10 && lastResponse !== "Err\r\n") {
      // Parse BT and ET values from the data string
      const btHex = lastResponse.substring(1, 5); // Assuming BT is at positions 1-4
      const etHex = lastResponse.substring(7, 11); // Assuming MET is at positions 7-10

      const bt = parseInt(btHex, 16) / 10;
      const et = parseInt(etHex, 16) / 10;

      // Only log if the values are reasonable
      if (bt < 600 && bt > 0 && et < 600 && et > 0) {
        this.processData(bt, et)
      }
    }
  }

  processData(bt, et) {
    // Log the data
    const logTime = new Date();
    bt = parseFloat(bt)
    et = parseFloat(et)
    this.logData.push({ logTime, BT: bt, MET: et });

    // Update chart with new data
    this.updateChart();

    // Alert
    if (document.getElementById('enableAlarmCheckbox').checked) {
      const maxInterval = 1000 * 30;
      if (this.isInAlarmState() || !this.lastSpokeTime || (logTime - this.lastSpokeTime) > maxInterval) {
        speakWithVoice(`Temp is ${bt}`);
        this.lastSpokeTime = logTime;
      }
    }
  }

  isInAlarmState() {
    const maxTemp = parseInt(document.getElementById('maxTempInput').value, 10);
    // return last bt recorded in logData
    const lastBT = this.logData.at(-1).BT;
    return lastBT > maxTemp;
  }

  charge() {
    console.log("Roast started");
    this.roastStartTime = this.getLatestLogTime();
    this.updateChart();
    this.updateRoastDuration(); // Update roast duration when roast starts
    this.updateUIState();

    // Update duration every second
    this.enableDurationCounter();
    this.saveRoastData();
  }

  stopDurationCounter() {
    if (this.durationInterval) {
      clearInterval(this.durationInterval); // Ensure the interval is cleared
      this.durationInterval = null; // Reset to null to prevent re-initialization
    }
  }

  drop() {
    console.log("Roast ended");

    // Set the roast end time
    this.roastEndTime = new Date();

    // Stop updating the duration counter
    this.stopDurationCounter();

    // Stop logging
    this.stopLogging();

    // Calculate and display the final roast time
    if (this.roastStartTime && this.roastEndTime) {
      const duration = this.roastEndTime - this.roastStartTime;
      const minutes = Math.floor(duration / 60000);
      const seconds = ((duration % 60000) / 1000).toFixed(0);
      const formattedDuration = `${minutes}:${seconds < 10 ? '0' : ''}${seconds}`;
      document.getElementById("duration").textContent = `${formattedDuration}`;
    } else {
      document.getElementById("duration").textContent = "-";
    }
    this.updateUIState();

    this.saveRoastData();
  }



  updateRoastDuration(manualDuration) {
    const now = new Date();
    let duration = manualDuration || null;

    if (!manualDuration) {
      if (this.roastStartTime) {
        // Duration since roast started
        duration = now - this.roastStartTime;
      } else if (this.logStartTime) {
        // Duration since logging started
        duration = now - this.logStartTime;
      } else {
        document.getElementById("duration").textContent = "-";
        return;
      }
    }

    const minutes = Math.floor(duration / 60000);
    const seconds = ((duration % 60000) / 1000).toFixed(0);
    const formattedDuration = `${minutes}:${seconds < 10 ? '0' : ''}${seconds}`;
    document.getElementById("duration").textContent = formattedDuration;
  }

  getLatestLogTime() {
    return new Date(Math.max(...this.logData.map(entry => entry.logTime)));
  }

  updateChart() {
    // Determine the earliest logTime (either filtered data or entire data)
    const earliestTime = this.roastStartTime || Math.min(...this.logData.map(entry => entry.logTime));
    const filteredData = this.logData.filter(entry =>
      (!this.roastStartTime || entry.logTime >= this.roastStartTime) &&
      (!this.roastEndTime || entry.logTime <= this.roastEndTime)
    );

    // Load data to match
    if (this.roastDataToMatch) {
      const hasCache = this.roastDataToMatchCache && this.roastDataToMatchCache.coffeeBatchNum === this.roastDataToMatch.coffeeBatchNum;
      if (!hasCache) this.roastDataToMatchCache = { coffeeBatchNum: this.roastDataToMatch.coffeeBatchNum };
      const logDataToMatchCutoff = new Date(this.roastDataToMatch.roastStartTime - (15 * 60 * 1000))  // Load 5min pre-roast data
      const logDataToMatch = this.roastDataToMatch.logData.filter(entry => entry.logTime > logDataToMatchCutoff);
      let earliestTimeToMatch = this.roastStartTime ? this.roastDataToMatch.roastStartTime : null;
      if (!earliestTimeToMatch)
        earliestTimeToMatch = hasCache && this.roastDataToMatchCache.earliestTime ? this.roastDataToMatchCache.earliestTime : (this.roastDataToMatchCache.earliestTime = new Date(Math.min(...logDataToMatch.map(entry => entry.logTime))));
      const didEarliestTimeChange = this.roastDataToMatchCache.previousEarliestTime !== earliestTimeToMatch;
      const filteredDataToMatch = hasCache && !didEarliestTimeChange ? this.roastDataToMatchCache.filteredData : this.roastDataToMatchCache.filteredData = logDataToMatch.filter(entry =>
        entry.logTime >= earliestTimeToMatch &&
        (!this.roastStartTime || entry.logTime <= this.roastDataToMatch.roastEndTime)
      );

      this.roastDataToMatchCache.previousEarliestTime = earliestTimeToMatch;


      // Update chart datasets
      this.chart.data.datasets[3] = {
        label: 'Target BT',
        data: filteredDataToMatch.map(entry => { return { x: new Date(entry.logTime - earliestTimeToMatch).getTime(), y: entry.BT } }),
        borderColor: 'rgba(72, 152, 214, 0.5)',
        borderWidth: 1,
        borderDash: [5, 5], // Dashed line
        fill: false, // Ensure the line is not filled
        pointRadius: 0 // Hide points
      };

      this.chart.data.datasets[4] = {
        label: 'Target ET',
        data: filteredDataToMatch.map(entry => { return { x: new Date(entry.logTime - earliestTimeToMatch).getTime(), y: entry.MET } }),
        borderColor: 'rgba(212, 20, 61, 0.5)',
        borderWidth: 1,
        borderDash: [5, 5], // Dashed line
        fill: false, // Ensure the line is not filled
        pointRadius: 0 // Hide points
      };

      this.chart.data.datasets[5] = {
        label: 'Target RoR',
        data: this.calculateRateOfRise(this.chart.data.datasets[3].data),
        borderColor: 'rgba(65, 172, 67, 0.5)',
        borderWidth: 1,
        borderDash: [5, 5], // Dashed line
        fill: false, // Ensure the line is not filled
        pointRadius: 0, // Hide points
        yAxisID: 'y1'
      };
    } else {
      // No target roast, remove datasets
      this.chart.data.datasets.splice(3);
    }

    // Update bt/et datasets
    this.chart.options.scales.x.ticks.display = true;
    const btData = this.chart.data.datasets[0].data = filteredData.map(entry => { return { x: new Date(entry.logTime - earliestTime).getTime(), y: entry.BT } });
    const etData = this.chart.data.datasets[1].data = filteredData.map(entry => { return { x: new Date(entry.logTime - earliestTime).getTime(), y: entry.MET } });
    const rorData = this.chart.data.datasets[2].data = this.calculateRateOfRise(btData);
    this.chart.update();


    // Update UI
    document.getElementById("BT").textContent = btData.length ? btData.at(-1).y.toFixed(1) : '-'
    document.getElementById("ET").textContent = etData.length ? etData.at(-1).y.toFixed(1) : '-'
    document.getElementById("RoR").textContent = rorData.length ? rorData.at(-1).y.toFixed(1) : '-'
    this.updateStageTimes(btData);
  }

  updateStageTimes(dataset) {
    if (dataset.length < 2) {
      document.getElementById("fc-time").textContent = '-';
      this.drawBar(0, null, null, null);
      return;
    }

    // Initialize stage times
    let dryDoneTime = null;
    let maillardDoneTime = null;
    let devDoneTime = null;

    // Determine the earliest logTime
    const earliestTime = Math.min(...dataset.map(entry => entry.x));
    const totalRoastTime = (Math.max(...dataset.map(entry => entry.x)) - earliestTime) / 1000; // Total roast time in seconds
    if (totalRoastTime <= 0) {
      document.getElementById("fc-time").textContent = '-';
      this.drawBar(0, null, null, null);
      return;
    }

    // Process data to find stage times [skip if we're logging and not roasting yet]
    if (!(this.isLogging() && !this.isRoasting())) {
      for (let i = 0; i < dataset.length; i++) {
        const entry = dataset[i];
        const timeElapsed = (entry.x - earliestTime) / 1000; // Convert to seconds

        if (entry.y >= 300 && !dryDoneTime && timeElapsed >= 60) {
          dryDoneTime = timeElapsed;
          continue;
        }
        if (entry.y >= 380 && dryDoneTime && !maillardDoneTime) {
          maillardDoneTime = timeElapsed;
          continue;
        }
      }

      // Adjust to get updated time of current segment
      if (!dryDoneTime) {
        dryDoneTime = totalRoastTime;
      } else if (!maillardDoneTime) {
        maillardDoneTime = totalRoastTime;
      } else {
        devDoneTime = totalRoastTime;
      }
    }

    // Helper function to format time and percentage
    function formatTimeAndPercentage(stageStart, stageEnd) {
      const stageDuration = stageEnd - stageStart;
      const minutes = Math.floor(stageDuration / 60);
      const seconds = Math.floor(stageDuration % 60);
      const percentage = ((stageDuration / totalRoastTime) * 100).toFixed(1);
      return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')} (${percentage}%)`;
    }

    // Update HTML fields
    document.getElementById("fc-time").textContent = maillardDoneTime ? formatTimeAndPercentage(0, maillardDoneTime) : '-';
    this.drawBar(totalRoastTime, dryDoneTime, maillardDoneTime ? maillardDoneTime - dryDoneTime : null, devDoneTime ? devDoneTime - maillardDoneTime : null);
  }

  formatTime(seconds) {
    const minutes = Math.floor(seconds / 60).toString().padStart(2, '0');
    const secs = Math.floor(seconds % 60).toString().padStart(2, '0');
    return `${minutes}:${secs}`;
  }

  createSegment(duration, total, className, label) {
    const segment = document.createElement('div');
    segment.className = `segment ${className}`;
    const percentage = ((duration / total) * 100).toFixed(1);
    segment.style.width = `${percentage}%`;
    segment.textContent = `${label} (${this.formatTime(duration)} / ${percentage}%)`;
    return segment;
  }

  drawBar(totalRoastTime, totalDryTime, totalMaillardTime, totalDevTime) {
    const barContainer = document.getElementById('bar-container');
    const chartArea = Chart.getChart(document.getElementById('chart')).chartArea;
    const chartWidth = chartArea.right - chartArea.left;
    barContainer.style.width = `${chartWidth}px`;
    barContainer.innerHTML = '';

    if (totalDryTime) {
      barContainer.appendChild(this.createSegment(totalDryTime, totalRoastTime, 'dry', 'Drying'));
    }
    if (totalMaillardTime) {
      barContainer.appendChild(this.createSegment(totalMaillardTime, totalRoastTime, 'maillard', 'Maillard'));
    }
    if (totalDevTime) {
      barContainer.appendChild(this.createSegment(totalDevTime, totalRoastTime, 'dev', 'Development'));
    }
  }

  calculateRateOfRise(data) {
    if (data.length < 2) return []

    // Step 1: Calculate raw RoR values
    const roR = []
    for (let i = 1; i < data.length; i++) {
      const deltaTime = (data[i].x - data[i - 1].x) / 60000 // Convert ms to minutes
      const deltaTemp = data[i].y - data[i - 1].y

      // Calculate RoR as °F per minute
      const rateOfRise = deltaTemp / deltaTime
      roR.push({ x: data[i].x, y: rateOfRise })
    }

    // Step 2: Resample data to ensure consistent intervals
    const resampledRoR = this.resampleData(roR, 1000 * 10) // Resample every 1000 ms

    // Step 3: Detect and remove outliers using interquartile range (IQR)
    const cleanedRoR = this.removeOutliers(resampledRoR)

    // Step 4: Apply weighted rolling average for smoothing
    const smoothedRoR = this.applyWeightedRollingAverage(cleanedRoR, 5) // Window size of 5

    return smoothedRoR
  }

  resampleData(data, intervalMs) {
    const resampled = []
    let currentTime = data[0].x

    while (currentTime <= data[data.length - 1].x) {
      // Find nearest points around the current time
      const nearestPoints = data.filter(point =>
        Math.abs(point.x - currentTime) <= intervalMs / 2
      )

      // Average nearby points
      const avgValue = nearestPoints.reduce((sum, p) => sum + p.y, 0) / nearestPoints.length || 0

      resampled.push({ x: currentTime, y: avgValue })
      currentTime += intervalMs
    }

    return resampled
  }

  removeOutliers(data) {
    const values = data.map(point => point.y)
    const q1 = this.percentile(values, 25)
    const q3 = this.percentile(values, 75)
    const iqr = q3 - q1
    const lowerBound = q1 - 1.5 * iqr
    const upperBound = q3 + 1.5 * iqr

    return data.filter(point => point.y >= lowerBound && point.y <= upperBound)
  }

  percentile(data, percentile) {
    const sorted = [...data].sort((a, b) => a - b)
    const index = Math.floor(percentile / 100 * sorted.length)
    return sorted[index]
  }

  applyWeightedRollingAverage(data, windowSize) {
    const smoothed = []
    for (let i = 0; i < data.length; i++) {
      const window = data.slice(Math.max(0, i - windowSize + 1), i + 1)
      const weights = window.map((_, idx) => idx + 1) // Linearly increasing weights
      const weightedAvg = window.reduce((sum, point, idx) => sum + point.y * weights[idx], 0) /
        weights.reduce((sum, weight) => sum + weight, 0)
      smoothed.push({ x: data[i].x, y: weightedAvg })
    }
    return smoothed
  }


  targetRoastData(target = true) {
    if (this.loadedRoastData && target) {
      this.roastDataToMatch = this.loadedRoastData;
      this.updateChart();
      roastLogger.updateUIState();
    } else {
      if (this.roastDataToMatch && !target) {
        this.roastDataToMatch = null;
        this.updateChart();
        roastLogger.updateUIState();
      }
    }
  }

  saveRoastData() {
    this.savePending = true;
    if (!this.savePromise) {
      this.savePromise = this.flushSaveRequests()
        .catch((error) => {
          showError(`Failed to save roast data! | ${describeError(error)}`);
        })
        .finally(() => {
          this.savePromise = null;
          if (this.savePending) {
            this.saveRoastData();
          }
        });
    }
    return this.savePromise;
  }

  async flushSaveRequests() {
    while (this.savePending) {
      this.savePending = false;
      await this.saveRoastDataOnce();
    }
  }

  async saveRoastDataOnce() {
    const db = firebase.firestore();
    const docName = this.roastEndTime ? `roast_${this.roastStartTime.toISOString().replace(/[:.-]/g, '')}` : 'active';
    const roastDocument = db.collection(DB_COLLECTION).doc(docName);
    const roastData = {
      roastStartTime: this.roastStartTime ?? null,
      roastEndTime: this.roastEndTime ?? null,
      coffeeBatchNum: this.getCoffeeBatchNum(),
      coffeeName: this.getCoffeeName(),
      coffeeAmount: this.getCoffeeAmount(),
      coffeePostAmount: this.getCoffeePostAmount(),
      logData: this.logData,
    };

    await retryFirestoreOperation(
      () => roastDocument.set(roastData),
      SAVE_ATTEMPTS,
      SAVE_TIMEOUT_MS,
      `Saving roast data as '${docName}'`
    );
    console.log(`Saved roast data as '${docName}' in db!`);

    if (this.roastEndTime) {
      await retryFirestoreOperation(
        () => db.collection(DB_COLLECTION).doc('active').delete(),
        SAVE_ATTEMPTS,
        SAVE_TIMEOUT_MS,
        'Deleting the active roast document'
      );
      console.log('Deleted the active roast document.');
    }
  }

  loadRoastData(roastData) {
    // Convert timestamps back into Date objects
    if (roastData.logData) {
      roastData.logData = roastData.logData.map(logEntry => {
        return {
          ...logEntry,
          logTime: logEntry.logTime.toDate()  // Convert timestamp to Date object
        };
      });
    } else {
      roastData.logData = [];
    }

    // Load start/end times
    roastData.roastStartTime = roastData.roastStartTime ? roastData.roastStartTime.toDate() : null;
    roastData.roastEndTime = roastData.roastEndTime ? roastData.roastEndTime.toDate() : null;

    // Load info
    this.logData = roastData.logData;
    this.loadedRoastData = roastData;
    this.roastStartTime = roastData.roastStartTime;
    this.roastEndTime = roastData.roastEndTime;
    if (this.roastEndTime) {
      this.updateRoastDuration(this.roastEndTime - this.roastStartTime);
    }

    this.setCoffeeBatchNum(roastData.coffeeBatchNum ?? '0');
    this.setCoffeeName(roastData.coffeeName ?? '');
    this.setCoffeeAmount(roastData.coffeeAmount ?? 120, roastData.coffeePostAmount ?? "");

    this.updateUIState();
    this.updateChart();
  }
}


// Initialize the BluetoothRoastLogger
const roastLogger = new BluetoothRoastLogger(debug);
roastLogger.updateUIState();

// Connect Button Logic
document.getElementById("connectButton").addEventListener("click", async () => {
  await roastLogger.connect();
});

// Start/Stop Logging
document.getElementById("startButton").addEventListener("click", () => {
  roastLogger.startLogging();
});

document.getElementById("stopButton").addEventListener("click", () => {
  roastLogger.stopLogging();
});

// Charge/Drop Buttons
document.getElementById("chargeButton").addEventListener("click", () => {
  roastLogger.charge();
});

document.getElementById("dropButton").addEventListener("click", () => {
  roastLogger.drop();
});

document.getElementById("saveButton").addEventListener("click", () => {
  roastLogger.saveRoastData();
});

document.getElementById('loadButton').addEventListener('click', () => loadRoastNames());

document.getElementById("pinButton").addEventListener("click", () => {
  roastLogger.targetRoastData();
});

document.getElementById("unpinButton").addEventListener("click", () => {
  roastLogger.targetRoastData(false);
});

// Close popup
document.getElementById('closeRoastSelectionPopup').addEventListener('click', () => {
  document.getElementById('roastSelectionPopup').style.display = 'none';
});

document.getElementById('roastSearchInput').addEventListener('input', filterRoastNames);

const enableAlarmCheckbox = document.getElementById('enableAlarmCheckbox');
const maxTempInput = document.getElementById('maxTempInput');
const alarmCookieOptions = 'max-age=31536000; path=/; SameSite=Lax';

function getCookie(name) {
  const cookie = document.cookie.split('; ').find(item => item.startsWith(`${name}=`));
  return cookie ? cookie.slice(name.length + 1) : null;
}

const savedAlarmEnabled = getCookie('tempAlarmEnabled');
if (savedAlarmEnabled !== null) {
  enableAlarmCheckbox.checked = savedAlarmEnabled === 'true';
}
const savedMaxTemp = getCookie('maxTemp');
if (savedMaxTemp !== null) {
  maxTempInput.value = savedMaxTemp;
}
maxTempInput.style.display = enableAlarmCheckbox.checked ? 'inline-block' : 'none';

enableAlarmCheckbox.addEventListener('change', function () {
  maxTempInput.style.display = this.checked ? 'inline-block' : 'none';
  document.cookie = `tempAlarmEnabled=${this.checked}; ${alarmCookieOptions}`;
  if (this.checked) {
    speakWithVoice(""); // Required to enable on iOS from human click
  }
});

maxTempInput.addEventListener('input', function () {
  document.cookie = `maxTemp=${this.value}; ${alarmCookieOptions}`;
});

document.getElementById('coffeeName').addEventListener('input', function () {
  roastLogger.updateUIState();
});

function initApp() {
  const db = firebase.firestore();
  var docRef = db.collection(DB_COLLECTION).doc("active");
  docRef.get().then((doc) => {
    if (doc.exists) {
      console.log("Got active roast data:", doc.data());
      roastLogger.loadRoastData(doc.data());
    } else {
      // doc.data() will be undefined in this case
      console.log("No active roast found");
    }
  }).catch((error) => {
    showError(`Failed to load state from database! | ${error}`);
  });
}

let isSpeaking = false;
const voice = getVoice();

function getVoice() {
  const voices = window.speechSynthesis.getVoices();

  // Select a specific voice by name (example: "Google US English")
  const voice = voices.find(v => v.name === "Samantha");
  if (voice) {
    return voice;
  } else {
    // default to first voice
    return voices[0];
  }
}

async function loadRoastNames() {
  const loadButton = document.getElementById('loadButton');
  const popup = document.getElementById('roastSelectionPopup');
  const roastNamesList = document.getElementById('roastNamesList');
  const searchInput = document.getElementById('roastSearchInput');
  popup.style.display = 'flex';
  popup.classList.add('is-loading');
  loadButton.disabled = true;
  searchInput.disabled = true;
  showRoastLoadProgress('Loading roasts...');

  try {
    const db = firebase.firestore();
    const collectionRef = db.collection(DB_COLLECTION);
    const roastQuery = collectionRef.where(firebase.firestore.FieldPath.documentId(), '>=', 'roast_')
      .orderBy('roastStartTime', 'desc');
    let querySnapshot;

    for (let attempt = 1; attempt <= ROAST_LOAD_ATTEMPTS; attempt++) {
      if (attempt > 1)
        showRoastLoadProgress(`Retrying roast load (${attempt}/${ROAST_LOAD_ATTEMPTS})...`);

      try {
        querySnapshot = await withTimeout(
          roastQuery.get(),
          ROAST_LOAD_TIMEOUT_MS,
          'Roast list request'
        );
        break;
      } catch (error) {
        console.error(`Error loading roasts (attempt ${attempt}/${ROAST_LOAD_ATTEMPTS}):`, error);
        if (attempt === ROAST_LOAD_ATTEMPTS) {
          showRoastLoadError(error);
          return;
        }

        showRoastLoadProgress(`Unable to load roasts. Retrying (${attempt + 1}/${ROAST_LOAD_ATTEMPTS})...`);
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }

    roastDocuments = querySnapshot.docs;
    document.getElementById('roastSearchInput').value = '';
    filterRoastNames();
  } catch (error) {
    console.error("Unable to initialize roast loading:", error);
    showRoastLoadError(error);
  } finally {
    loadButton.disabled = false;
    searchInput.disabled = false;
    popup.classList.remove('is-loading');
  }
}

function showRoastLoadProgress(message) {
  const progress = document.createElement('div');
  progress.className = 'roast-load-progress';
  const spinner = document.createElement('div');
  spinner.className = 'roast-load-spinner';
  spinner.setAttribute('aria-hidden', 'true');
  const status = document.createElement('p');
  status.textContent = message;
  progress.append(spinner, status);
  document.getElementById('roastNamesList').replaceChildren(progress);
}

function showRoastLoadError(error) {
  const roastNamesList = document.getElementById('roastNamesList');
  roastNamesList.innerHTML = '';
  const errorMessage = document.createElement('p');
  const errorDetails = error && error.code
    ? `${error.code}: ${error.message || 'Unknown error'}`
    : error && error.message || String(error);
  errorMessage.textContent = `Could not load roasts: ${errorDetails}. Check your connection and try again.`;
  const retryButton = document.createElement('button');
  retryButton.className = 'roast-name-button';
  retryButton.textContent = 'Retry';
  retryButton.addEventListener('click', () => loadRoastNames());
  roastNamesList.append(errorMessage, retryButton);
}

function filterRoastNames() {
  const searchTerm = document.getElementById('roastSearchInput').value.trim().toLocaleLowerCase();
  const roastNamesList = document.getElementById('roastNamesList');
  roastNamesList.innerHTML = '';

  const matchingRoasts = roastDocuments.filter((doc) => {
    const data = doc.data();
    return `${data.coffeeBatchNum} ${data.coffeeName || ''}`.toLocaleLowerCase().includes(searchTerm);
  });

  if (matchingRoasts.length === 0) {
    roastNamesList.textContent = 'No matching roasts.';
    return;
  }

  matchingRoasts.forEach((doc) => {
    const roast = doc.data();
    const roastDate = roast.roastStartTime.toDate().toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
    const roastButton = document.createElement('button');
    roastButton.className = 'roast-name-button';
    roastButton.textContent = `#${roast.coffeeBatchNum} - ${roast.coffeeName || ''} - ${roastDate}`;
    roastButton.addEventListener('click', () => loadRoastDetails(doc));
    roastNamesList.appendChild(roastButton);
  });
}

function loadLastRoast(processRoastDataCallback) {
  const db = firebase.firestore();
  const collectionRef = db.collection(DB_COLLECTION);

  collectionRef.where(firebase.firestore.FieldPath.documentId(), '>=', 'roast_')
    .orderBy('roastStartTime', 'desc')
    .limit(1)
    .get()
    .then((querySnapshot) => {
      if (!querySnapshot.empty) {
        const doc = querySnapshot.docs[0]; // Access the first (and only) document
        console.log("Last Record:", doc.id, "=>", doc.data());
        processRoastDataCallback(doc.data());
      } else {
        console.log("No records found.");
      }
    })
    .catch((error) => {
      console.error("Error loading last roast: ", error);
    });
}

function getNextBatchNum(processNextBatchNumCallback) {
  loadLastRoast((lastRoast) => {
    if (!lastRoast)
      processNextBatchNumCallback(1);
    else
      processNextBatchNumCallback(parseInt(lastRoast.coffeeBatchNum) + 1);
  });
}

function loadRoastDetails(doc) {
  // Display details of the selected roast (doc.data())
  console.log("Roast details:", doc.data());
  roastLogger.loadRoastData(doc.data());
  // Hide popup after selecting
  document.getElementById('roastSelectionPopup').style.display = 'none';
}

function speakWithVoice(text) {
  if (!isSpeaking) {
    isSpeaking = true;
    try {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.onend = () => {
        console.log("Finished speaking!");
        isSpeaking = false;
      };
      utterance.voice = voice;
      utterance.volume = 1; // Full volume
      utterance.rate = 1;   // Normal rate
      utterance.pitch = 1;  // Normal pitch
      speechSynthesis.speak(utterance);
    } catch {
      isSpeaking = false;
    }
  }
}

function showError(msg) {
  console.error(msg);
  document.getElementById("errorMessage").textContent = msg;
}