/**
 * Platform word lists of module 26 (BR-26-12, BR-26-43). Code constants, kept short on purpose: common English terms and the most common
 * Hindi, Marathi and Gujarati terms in Latin script, plus common Hindi and Marathi terms in Devanagari. A longer platform-level list is
 * future work (spec 17, open question 5).
 *
 * Entries are already in normalised form (lower case, digits and symbols mapped, see `normalise` in `community.text.ts`). A multi-word
 * entry matches consecutive words. Tests never spell these words: they pass their own placeholder list to the filter.
 */
export const PROFANITY_WORDS: readonly string[] = [
  // English
  'fuck',
  'fucker',
  'fucking',
  'motherfucker',
  'shit',
  'bullshit',
  'bitch',
  'bastard',
  'asshole',
  'dick',
  'dickhead',
  'cunt',
  'slut',
  'whore',
  'wanker',
  // Hindi (Latin script)
  'chutiya',
  'chutiye',
  'madarchod',
  'maderchod',
  'bhenchod',
  'behenchod',
  'bhosdike',
  'bhosdiwale',
  'gandu',
  'randi',
  'harami',
  'lund',
  'lauda',
  'loda',
  'gaand',
  'kutta kamina',
  'kamina',
  'kamine',
  'kameena',
  'kaminey',
  'saala',
  'teri maa ki',
  // Hindi (Devanagari; stored NFKD, as `normalise` gives them)
  'साला',
  'कमीना',
  'कमीने',
  'हरामी',
  'चूतिया',
  'चुतिया',
  'मादरचोद',
  'बहनचोद',
  'भेनचोद',
  'भोसड़ीके',
  'गांडू',
  'रंडी',
  'लौड़ा',
  // Marathi (Latin script)
  'zavadya',
  'zavnya',
  'bhadwa',
  'bhadkhau',
  'lavdya',
  'aai zavli',
  // Marathi (Devanagari)
  'भडवा',
  'भडव्या',
  'झवाड्या',
  'लवड्या',
  'आईघाल्या',
  // Gujarati (Latin script)
  'lodu',
  'gando',
  'tari maa ni',
  'chodu',
];

/**
 * Prohibited marketplace terms (BR-26-43): weapons, alcohol, tobacco, drugs, prescription medicines, live animals for sale, counterfeit
 * goods, adult content, financial schemes. Same normalised form and matching as the profanity list. Words with common harmless uses
 * (glue gun, wine glass, weed remover, prescription glasses) are left out on purpose; moderators handle the rest through reports.
 */
export const PROHIBITED_TERMS: readonly string[] = [
  // weapons
  'pistol',
  'revolver',
  'rifle',
  'firearm',
  'ammunition',
  'bullets',
  'airgun',
  'air gun',
  'explosive',
  'fireworks license',
  // alcohol
  'alcohol',
  'liquor',
  'whisky',
  'whiskey',
  'vodka',
  'daru',
  // tobacco
  'tobacco',
  'cigarette',
  'cigarettes',
  'cigar',
  'gutkha',
  'vape',
  'e cigarette',
  // drugs
  'ganja',
  'charas',
  'cocaine',
  'heroin',
  'mdma',
  'marijuana',
  'cannabis',
  // prescription medicines
  'prescription medicine',
  'prescription medicines',
  'prescription drugs',
  'codeine',
  'sleeping pills',
  // live animals for sale
  'puppy for sale',
  'puppies for sale',
  'kitten for sale',
  'pet for sale',
  'live animal',
  'live animals',
  // counterfeit goods
  'counterfeit',
  'first copy',
  'fake brand',
  'duplicate brand',
  // adult content
  'porn',
  'adult content',
  'adult video',
  'escort',
  // financial schemes
  'ponzi',
  'chit fund',
  'investment scheme',
  'double your money',
  'mlm',
  'crypto scheme',
  'guaranteed returns',
];
