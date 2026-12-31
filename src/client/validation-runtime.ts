import {z} from 'zod';

// Configure before importing app schemas. Zod's optional code-generation probe
// otherwise attempts eval, which the public browser policy deliberately blocks.
z.config({jitless:true});
