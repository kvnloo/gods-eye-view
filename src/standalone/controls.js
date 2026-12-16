import { createApplicationControls } from '../app/controls.js';
import { applicationServices } from '../services/application.js';
import { homeCountryView } from '../homeCountry.js';
export function createStandaloneControls(options) {
  return createApplicationControls({
    // The planet over the visitor's country; the title's logo goes back here.
    startView: homeCountryView(),
    spotWeatherService: applicationServices.weather,
    ...options,
  });
}
