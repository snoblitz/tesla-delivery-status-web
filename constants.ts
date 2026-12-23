export const AUTH_URL = 'https://auth.tesla.com/oauth2/v3/authorize';
export const AUTH_API_URL = '/api/auth';
export const AUTH_CALLBACK_PATH = '/auth/callback';
export const TOKEN_STORAGE_KEY = 'tesla-fleet-tokens-v1';
export const AUTH_SESSION_KEY = 'tesla-fleet-auth-v1';
export const GITHUB_REPO_URL = 'https://github.com/snoblitz/tesla-delivery-status-web';

export const COMPOSITOR_BASE_URL = 'https://static-assets.tesla.com/configurator/compositor';

export const FALLBACK_CAR_IMAGE_URLS: Record<string, string> = {
  'S': 'https://digitalassets.tesla.com/tesla-contents/image/upload/f_auto,q_auto/Mega-Menu-Vehicles-Model-S.png',
  '3': 'https://digitalassets.tesla.com/tesla-contents/image/upload/f_auto,q_auto/Mega-Menu-Vehicles-Model-3-Performance-LHD.png',
  'X': 'https://digitalassets.tesla.com/tesla-contents/image/upload/f_auto,q_auto/Mega-Menu-Vehicles-Model-X.png',
  'Y': 'https://digitalassets.tesla.com/tesla-contents/image/upload/f_auto,q_auto/Mega-Menu-Vehicles-Model-Y-2-v2.png',
  'CYBERTRUCK': 'https://digitalassets.tesla.com/tesla-contents/image/upload/f_auto,q_auto/Mega-Menu-Vehicles-Cybertruck-1x.png',
};

export const DELIVERY_CHECKLIST = [
  {
    title: "Pre-Delivery Tasks",
    items: [
      { id: 'payment', text: 'Finalize payment or financing' },
      { id: 'insurance', text: 'Arrange vehicle insurance' },
      { id: 'documents', text: 'Review all final documents in your account' },
      { id: 'charging', text: 'Install or prepare home charging solution' },
      { id: 'trade-in', text: 'Prepare your trade-in vehicle (if applicable)' },
    ]
  },
  {
    title: "Delivery Day Inspection",
    items: [
      { id: 'exterior', text: 'Inspect exterior for paint defects or panel gaps' },
      { id: 'interior', text: 'Inspect interior for scuffs, stains, or damage' },
      { id: 'wheels', text: 'Check wheels and tires for scrapes or damage' },
      { id: 'glass', text: 'Inspect all glass for chips or cracks' },
      { id: 'accessories', text: 'Verify all accessories are present (charging cables, mats, etc.)' },
      { id: 'software', text: 'Check infotainment screen and basic software functions' },
      { id: 'charging_test', text: 'Confirm vehicle is charging correctly with provided cable' },
    ]
  }
];

export const DIFF_KEY_LABELS: Record<string, string> = {
  'order.orderStatus': 'Order Status',
  'order.vin': 'VIN',
  'details.tasks.deliveryDetails.regData.reggieLicensePlate': 'License Plate',
  'order.mktOptions': 'Vehicle Options',
  'order.ownerCompanyName': 'Company Name',
  'details.tasks.scheduling.deliveryWindowDisplay': 'Delivery Window',
  'details.tasks.scheduling.apptDateTimeAddressStr': 'Delivery Appointment',
  'details.tasks.finalPayment.data.etaToDeliveryCenter': 'ETA to Delivery Center',
  'details.tasks.registration.orderDetails.vehicleRoutingLocation': 'Vehicle Location',
  'details.tasks.scheduling.deliveryType': 'Delivery Method',
  'details.tasks.scheduling.deliveryAddressTitle': 'Delivery Center',
  'details.tasks.registration.orderDetails.vehicleOdometer': 'Odometer',
  'details.tasks.registration.orderDetails.reservationDate': 'Reservation Date',
  'details.tasks.registration.orderDetails.orderBookedDate': 'Order Booked Date',
};
