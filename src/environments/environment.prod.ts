export const environment = {
  production: true,
  appUrl: 'https://previsa.site',
  // O back-end Node roda em email.previsa.site; previsa.site/api não existe no
  // Hostinger (404), então o front publicado precisa chamar o subdomínio.
  emailApiUrl: 'https://email.previsa.site',
  pluggyApiUrl: 'https://email.previsa.site',
  appCheckSiteKey: '6LfYvT4tAAAAAP1oFV8lAZHtEDrq2XTPVDXeIizD',
  firebase: {
    apiKey: 'AIzaSyCp-DVWCcRwJvCQwb0i0xuyMTl1geKDDYA',
    authDomain: 'minhas-financas-75277.firebaseapp.com',
    projectId: 'minhas-financas-75277',
    storageBucket: 'minhas-financas-75277.firebasestorage.app',
    messagingSenderId: '694437607652',
    appId: '1:694437607652:web:87eba7e0fa1408ca8654f1',
    measurementId: 'G-VL87E8ZCB0'
  }
};
