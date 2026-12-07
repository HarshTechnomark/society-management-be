import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { fkColumn, idColumn, timestampColumns } from './_columns';
import type {
  DuplicateReason,
  PdfStatus,
  ShareCertificateStatus,
  ShareCertificateType,
  ShareHolder,
} from '../modules/documents/documents.constants';

/** Module 23 section 7.5: a share certificate (Form J style register; permanent). `holdersJson` items carry `registerEntryId` (README D5). Versioned. */
export class ShareCertificate extends Model<
  InferAttributes<ShareCertificate>,
  InferCreationAttributes<ShareCertificate>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare unitId: number;
  declare certificateType: CreationOptional<ShareCertificateType>;
  declare certificateNo: CreationOptional<string | null>;
  declare status: CreationOptional<ShareCertificateStatus>;
  declare holdersJson: ShareHolder[];
  declare holderNames: string;
  declare sharesCount: number;
  declare shareNoFrom: number;
  declare shareNoTo: number;
  declare faceValuePaise: number;
  declare totalValuePaise: number;
  declare paidUpPaise: number;
  declare issueDate: CreationOptional<string | null>;
  declare duplicateOfId: CreationOptional<number | null>;
  declare duplicateReason: CreationOptional<DuplicateReason | null>;
  declare indemnityFileId: CreationOptional<number | null>;
  declare previousCertificateId: CreationOptional<number | null>;
  declare supersededById: CreationOptional<number | null>;
  declare supersededOn: CreationOptional<string | null>;
  declare transferredOn: CreationOptional<string | null>;
  declare endorsementText: CreationOptional<string | null>;
  declare ownershipTransferId: CreationOptional<number | null>;
  declare cancelledOn: CreationOptional<string | null>;
  declare cancelReason: CreationOptional<string | null>;
  declare approvalRequestId: CreationOptional<number | null>;
  declare decisionNote: CreationOptional<string | null>;
  declare pdfStatus: CreationOptional<PdfStatus>;
  declare pdfFileId: CreationOptional<number | null>;
  declare pdfSha256: CreationOptional<string | null>;
  declare verifyCode: CreationOptional<string | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const opt = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const day = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    ShareCertificate.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        unitId: fkColumn(false),
        certificateType: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'ORIGINAL' },
        certificateNo: opt(30),
        status: { type: DataTypes.STRING(18), allowNull: false, defaultValue: 'DRAFT' },
        holdersJson: { type: DataTypes.JSON, allowNull: false },
        holderNames: { type: DataTypes.STRING(400), allowNull: false },
        sharesCount: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
        shareNoFrom: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
        shareNoTo: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
        faceValuePaise: { type: DataTypes.BIGINT, allowNull: false },
        totalValuePaise: { type: DataTypes.BIGINT, allowNull: false },
        paidUpPaise: { type: DataTypes.BIGINT, allowNull: false },
        issueDate: day(),
        duplicateOfId: fkColumn(true),
        duplicateReason: opt(10),
        indemnityFileId: fkColumn(true),
        previousCertificateId: fkColumn(true),
        supersededById: fkColumn(true),
        supersededOn: day(),
        transferredOn: day(),
        endorsementText: opt(500),
        ownershipTransferId: fkColumn(true),
        cancelledOn: day(),
        cancelReason: opt(300),
        approvalRequestId: fkColumn(true),
        decisionNote: opt(500),
        pdfStatus: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'NOT_APPLICABLE' },
        pdfFileId: fkColumn(true),
        pdfSha256: opt(64),
        verifyCode: opt(16),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'share_certificates' },
    );
  }
}
