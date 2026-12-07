import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { fkColumn, idColumn, timestampColumns } from './_columns';
import type { NominationStatus, NomineeRelationship } from '../modules/documents/documents.constants';

/** Module 23 section 7.6: one nominee of a nomination set of a register entry (permanent; no `version`, the member entry is locked first). */
export class Nomination extends Model<InferAttributes<Nomination>, InferCreationAttributes<Nomination>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare memberEntryId: number;
  declare unitId: number;
  declare setNo: number;
  declare seqNo: number;
  declare nomineeName: string;
  declare relationship: NomineeRelationship;
  declare nomineeDateOfBirth: CreationOptional<string | null>;
  declare nomineeAddress: string;
  declare nomineeMobile: CreationOptional<string | null>;
  declare sharePercent: string;
  declare guardianName: CreationOptional<string | null>;
  declare nominationDate: string;
  declare witnessName: CreationOptional<string | null>;
  declare formFileId: CreationOptional<number | null>;
  declare status: CreationOptional<NominationStatus>;
  declare revokedOn: CreationOptional<string | null>;
  declare revokeReason: CreationOptional<string | null>;
  declare effectedOn: CreationOptional<string | null>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const opt = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const day = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    Nomination.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        memberEntryId: fkColumn(false),
        unitId: fkColumn(false),
        setNo: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false },
        seqNo: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false },
        nomineeName: { type: DataTypes.STRING(150), allowNull: false },
        relationship: { type: DataTypes.STRING(10), allowNull: false },
        nomineeDateOfBirth: day(),
        nomineeAddress: { type: DataTypes.STRING(300), allowNull: false },
        nomineeMobile: opt(10),
        sharePercent: { type: DataTypes.DECIMAL(7, 4), allowNull: false },
        guardianName: opt(150),
        nominationDate: { type: DataTypes.DATEONLY, allowNull: false },
        witnessName: opt(150),
        formFileId: fkColumn(true),
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'ACTIVE' },
        revokedOn: day(),
        revokeReason: opt(300),
        effectedOn: day(),
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'nominations' },
    );
  }
}
