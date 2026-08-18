'use strict';

const http = require('http');
const https = require('https');

const PLUGIN_NAME = 'homebridge-http-power-switches-matter';
const PLATFORM_NAME = 'HttpPowerSwitchesMatter';

module.exports = (api) => {
  api.registerPlatform(
    PLUGIN_NAME,
    PLATFORM_NAME,
    HttpPowerSwitchesMatterPlatform,
  );
};

class HttpPowerSwitchesMatterPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.devices = Array.isArray(this.config.devices) ? this.config.devices : [];
    this.defaultPollingInterval = Math.max(1, Number(this.config.pollingInterval || 2));
    this.defaultTimeoutMs = Math.max(1000, Number(this.config.timeoutMs || 5000));
    this.cachedMatterAccessories = new Map();
    this.runtime = new Map();
    this.pollTimers = [];
    this.stopping = false;

    this.api.on('didFinishLaunching', () => {
      void this.start();
    });

    this.api.on('shutdown', () => {
      this.stopping = true;
      for (const timer of this.pollTimers) {
        clearInterval(timer);
      }
      this.pollTimers = [];
    });
  }

  // Matter-only plugin: remove any old HAP accessories if an earlier build made them.
  configureAccessory(accessory) {
    try {
      this.api.unregisterPlatformAccessories(
        PLUGIN_NAME,
        PLATFORM_NAME,
        [accessory],
      );
      this.log.info(`Removed legacy HAP accessory: ${accessory.displayName}`);
    } catch (error) {
      this.log.debug(`Could not remove legacy HAP accessory: ${error.message}`);
    }
  }

  configureMatterAccessory(accessory) {
    this.cachedMatterAccessories.set(accessory.UUID, accessory);
  }

  async start() {
    if (!this.api.isMatterAvailable()) {
      this.log.error('Matter is not available in this Homebridge version.');
      return;
    }

    if (!this.api.isMatterEnabled() || !this.api.matter) {
      this.log.error('Matter is not enabled for this bridge. Enable Matter on this plugin child bridge.');
      return;
    }

    if (!this.devices.length) {
      this.log.warn('No HTTP switch devices are configured.');
      return;
    }

    this.log.info(`Starting ${this.devices.length} Matter HTTP power switch(es).`);

    const valid = [];
    const configuredUUIDs = new Set();

    for (const raw of this.devices) {
      try {
        const device = this.normaliseDevice(raw);
        const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${device.deviceID}`);
        configuredUUIDs.add(uuid);
        valid.push({ device, uuid });
      } catch (error) {
        this.log.error(`Ignoring invalid device configuration: ${error.message}`);
      }
    }

    // If Homebridge exposes a Matter unregister function, remove stale cached devices.
    if (typeof this.api.matter.unregisterPlatformAccessories === 'function') {
      const stale = [...this.cachedMatterAccessories.values()].filter(
        accessory => !configuredUUIDs.has(accessory.UUID),
      );
      if (stale.length) {
        try {
          this.api.matter.unregisterPlatformAccessories(
            PLUGIN_NAME,
            PLATFORM_NAME,
            stale,
          );
          this.log.info(`Removed ${stale.length} stale Matter accessor${stale.length === 1 ? 'y' : 'ies'}.`);
        } catch (error) {
          this.log.warn(`Unable to remove stale Matter accessories: ${error.message}`);
        }
      }
    }

    const accessories = valid.map(({ device, uuid }) => this.makeMatterAccessory(device, uuid));

    this.api.matter.registerPlatformAccessories(
      PLUGIN_NAME,
      PLATFORM_NAME,
      accessories,
    );

    for (const { device, uuid } of valid) {
      this.runtime.set(device.deviceID, {
        device,
        uuid,
        on: false,
        power: 0,
        lastSuccess: 0,
      });

      this.log.info(`Registered Matter switch: ${device.deviceName}`);

      await this.pollDevice(device.deviceID);

      const timer = setInterval(
        () => void this.pollDevice(device.deviceID),
        device.pollingInterval * 1000,
      );
      this.pollTimers.push(timer);
    }
  }

  normaliseDevice(raw) {
    if (!raw || typeof raw !== 'object') {
      throw new Error('device must be an object');
    }

    const deviceID = String(raw.deviceID || '').trim();
    const deviceName = String(raw.deviceName || '').trim();
    const urlStatus = String(raw.urlStatus || '').trim();
    const urlON = String(raw.urlON || '').trim();
    const urlOFF = String(raw.urlOFF || '').trim();

    if (!deviceID) throw new Error('deviceID is required');
    if (!deviceName) throw new Error(`${deviceID}: deviceName is required`);
    if (!urlStatus) throw new Error(`${deviceID}: urlStatus is required`);
    if (!urlON) throw new Error(`${deviceID}: urlON is required`);
    if (!urlOFF) throw new Error(`${deviceID}: urlOFF is required`);

    return {
      deviceID,
      deviceName,
      deviceManufacturer: String(raw.deviceManufacturer || 'HTTP').trim() || 'HTTP',
      deviceModel: String(raw.deviceModel || 'HTTP Power Switch').trim() || 'HTTP Power Switch',
      urlON,
      urlOFF,
      urlStatus,
      stateName: String(raw.stateName || 'output').trim(),
      onStatusValue: raw.onStatusValue !== undefined ? raw.onStatusValue : true,
      offStatusValue: raw.offStatusValue !== undefined ? raw.offStatusValue : false,
      powerStateName: String(raw.powerStateName || 'apower').trim(),
      ignoreHttpsCertErrors: Boolean(raw.ignoreHttpsCertErrors),
      enableLogging: raw.enableLogging !== false,
      pollingInterval: Math.max(1, Number(raw.pollingInterval || this.defaultPollingInterval)),
      timeoutMs: Math.max(1000, Number(raw.timeoutMs || this.defaultTimeoutMs)),
    };
  }

  makeMatterAccessory(device, uuid) {
    const matter = this.api.matter;
    const outletType = matter.deviceTypes.OnOffOutlet;

    if (!outletType) {
      throw new Error('Homebridge Matter API does not expose deviceTypes.OnOffOutlet.');
    }

    return {
      UUID: uuid,
      displayName: device.deviceName,
      deviceType: outletType,
      manufacturer: device.deviceManufacturer,
      model: device.deviceModel,
      serialNumber: device.deviceID,
      softwareVersion: '1.0.0',
      context: {
        deviceID: device.deviceID,
        powerUnit: 'W',
      },
      clusters: {
        onOff: {
          onOff: false,
        },
        electricalPowerMeasurement: {
          activePower: 0,
        },
      },
      getState: (cluster, attribute) => {
        const runtime = this.runtime.get(device.deviceID);
        if (!runtime) return undefined;

        if (cluster === 'onOff' && attribute === 'onOff') {
          return runtime.on;
        }

        if (cluster === 'electricalPowerMeasurement' && attribute === 'activePower') {
          return Math.round(runtime.power * 1000);
        }

        return undefined;
      },
      handlers: {
        onOff: {
          on: async () => {
            await this.setDevicePower(device.deviceID, true);
          },
          off: async () => {
            await this.setDevicePower(device.deviceID, false);
          },
          toggle: async () => {
            const runtime = this.runtime.get(device.deviceID);
            await this.setDevicePower(device.deviceID, !(runtime?.on ?? false));
          },
        },
      },
    };
  }

  async setDevicePower(deviceID, turnOn) {
    const runtime = this.runtime.get(deviceID);
    if (!runtime) {
      throw new Error(`Unknown device ${deviceID}`);
    }

    const { device, uuid } = runtime;
    const targetUrl = turnOn ? device.urlON : device.urlOFF;

    try {
      await this.httpGet(targetUrl, device);

      runtime.on = turnOn;

      await this.api.matter.updateAccessoryState(
        uuid,
        'onOff',
        { onOff: turnOn },
      );

      if (device.enableLogging) {
        this.log.info(`${device.deviceName}: ${turnOn ? 'ON' : 'OFF'}`);
      }

      // Refresh from the authoritative status endpoint after switching.
      await this.pollDevice(deviceID);
    } catch (error) {
      this.log.error(`${device.deviceName}: failed to turn ${turnOn ? 'on' : 'off'}: ${error.message}`);
      throw error;
    }
  }

  async pollDevice(deviceID) {
    if (this.stopping) return;

    const runtime = this.runtime.get(deviceID);
    if (!runtime) return;

    const { device, uuid } = runtime;

    try {
      const payload = await this.httpGetJson(device.urlStatus, device);

      const rawState = getByPath(payload, device.stateName);
      const rawPower = getByPath(payload, device.powerStateName);

      const on = valuesEqual(rawState, device.onStatusValue);
      const power = Number(rawPower);

      runtime.on = on;
      runtime.power = Number.isFinite(power) ? power : 0;
      runtime.lastSuccess = Date.now();

      await Promise.allSettled([
        this.api.matter.updateAccessoryState(
          uuid,
          'onOff',
          { onOff: runtime.on },
        ),
        this.api.matter.updateAccessoryState(
          uuid,
          'electricalPowerMeasurement',
          { activePower: Math.round(runtime.power * 1000) },
        ),
      ]);

      if (device.enableLogging) {
        this.log.debug(
          `${device.deviceName}: ${runtime.on ? 'ON' : 'OFF'}, ${runtime.power.toFixed(2)} W`,
        );
      }
    } catch (error) {
      this.log.warn(`${device.deviceName}: status poll failed: ${error.message}`);
    }
  }

  httpGetJson(url, device) {
    return this.httpGet(url, device).then(body => {
      try {
        return JSON.parse(body);
      } catch (error) {
        throw new Error(`invalid JSON from ${url}: ${error.message}`);
      }
    });
  }

  httpGet(url, device) {
    return new Promise((resolve, reject) => {
      let parsed;
      try {
        parsed = new URL(url);
      } catch (error) {
        reject(new Error(`invalid URL: ${url}`));
        return;
      }

      const transport = parsed.protocol === 'https:' ? https : http;
      const options = {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': `${PLUGIN_NAME}/1.0.0`,
        },
      };

      if (parsed.protocol === 'https:' && device.ignoreHttpsCertErrors) {
        options.agent = new https.Agent({ rejectUnauthorized: false });
      }

      const request = transport.request(parsed, options, response => {
        const chunks = [];

        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const status = response.statusCode || 0;

          if (status < 200 || status >= 300) {
            reject(new Error(`HTTP ${status}${body ? `: ${body.slice(0, 200)}` : ''}`));
            return;
          }

          resolve(body);
        });
      });

      request.setTimeout(device.timeoutMs, () => {
        request.destroy(new Error(`request timed out after ${device.timeoutMs} ms`));
      });

      request.on('error', reject);
      request.end();
    });
  }
}

function getByPath(object, path) {
  if (!path) return undefined;

  const tokens = String(path)
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter(Boolean);

  let current = object;
  for (const token of tokens) {
    if (current === null || current === undefined) return undefined;
    current = current[token];
  }
  return current;
}

function valuesEqual(actual, expected) {
  if (typeof expected === 'boolean') {
    if (typeof actual === 'boolean') return actual === expected;
    return String(actual).toLowerCase() === String(expected).toLowerCase();
  }

  if (typeof expected === 'number') {
    return Number(actual) === expected;
  }

  return String(actual).toLowerCase() === String(expected).toLowerCase();
}
