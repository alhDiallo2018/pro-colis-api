-- Les anciennes méthodes restent lisibles dans les historiques.
ALTER TYPE "PaymentMethod" ADD VALUE IF NOT EXISTS 'paydunya';
