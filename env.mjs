// Loads .env.local. A module of its own because imports run before any other
// code in the importing file.
import dotenv from 'dotenv';

dotenv.config({ path: '.env.local' });
