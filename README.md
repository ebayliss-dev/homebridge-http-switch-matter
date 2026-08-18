# Homebridge HTTP Power Switches Matter

Matter-only Homebridge 2.x platform for HTTP-controlled switches/outlets with live power readings exposed through Matter Electrical Power Measurement.

## Example

```json
{
  "platform": "HttpPowerSwitchesMatter",
  "name": "HTTP Power Switches Matter",
  "pollingInterval": 2,
  "devices": [
    {
      "deviceID": "ecoflow-dishwasher",
      "deviceName": "Dishwasher",
      "deviceManufacturer": "EcoFlow",
      "deviceModel": "Plus Plug UK",
      "urlON": "http://192.168.1.30/rpc/Switch.Set?id=0&on=true",
      "urlOFF": "http://192.168.1.30/rpc/Switch.Set?id=0&on=false",
      "urlStatus": "http://192.168.1.30/rpc/Switch.GetStatus?id=0",
      "stateName": "output",
      "onStatusValue": true,
      "offStatusValue": false,
      "powerStateName": "apower"
    }
  ],
  "_bridge": {
    "username": "0E:97:1C:F4:1B:AD",
    "name": "HTTP Power Switches Matter",
    "matter": {}
  }
}
```

For Shelly-style status JSON such as:

```json
{"id":0,"source":"init","output":true,"apower":62.54,"voltage":242.1,"current":0.258}
```

set `stateName` to `output` and `powerStateName` to `apower`.

Matter active power is supplied to Homebridge in milliwatts, so 62.54 W is published as 62540 mW.
# homebridge-http-switch-matter
